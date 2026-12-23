// ============================================================
// PeerManager - WebRTC via PeerJS (custom transport, mobile-resilient)
// ============================================================

import Peer, { DataConnection } from 'peerjs';
import {
  NetworkMessage,
  LobbyState,
  LobbySlot,
  generateRoomCode,
  createLobby,
  generateResumeKey,
  serializeGameStateForViewer,
  deserializeGameState,
} from './protocol';
import { GameState, Difficulty } from '../engine/types';
import {
  buildPeerOptions,
  hostPeerId,
  peerErrorMessage,
  peerErrorType,
  sleep,
} from './peer-transport';

export type ConnectionStatus =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'error';

export class JoinRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JoinRejectedError';
  }
}

export class ConnectionCancelledError extends Error {
  constructor() {
    super('Connection cancelled');
    this.name = 'ConnectionCancelledError';
  }
}

export interface PeerManagerCallbacks {
  onStatusChange: (status: ConnectionStatus) => void;
  onLobbyUpdate: (lobby: LobbyState) => void;
  onGameStart: (state: GameState, playerIndex: number) => void;
  onGameStateSync: (state: GameState) => void;
  /** Fired when a player reclaims a seat mid-game */
  onPlayerRejoined?: (playerIndex: number, playerName: string) => void;
  /** Lobby or in-game display name change */
  onPlayerRenamed?: (playerIndex: number, playerName: string) => void;
  /** Fired when a human disconnects mid-game (host may AI-drive after a grace period) */
  onPlayerDisconnected?: (playerIndex: number) => void;
  /** Host only - playerIndex is the authenticated seat for this connection */
  onGameAction: (
    action: NetworkMessage & { type: 'game_action' },
    playerIndex: number,
  ) => void;
  onCharlestonTiles: (playerIndex: number, tileIds: number[]) => void;
  onCharlestonControl?: (kind: 'skip_pass' | 'skip_rest', playerIndex: number) => void;
  onChat: (playerName: string, message: string) => void;
  onError: (error: string) => void;
}

const JOIN_ATTEMPTS = 3;
const HOST_ID_ATTEMPTS = 5;
const JOIN_TIMEOUT_MS = 18000;
const HOST_OPEN_TIMEOUT_MS = 16000;
const KEEPALIVE_MS = 6000;
const STALE_PEER_MS = 22000;
const FOREGROUND_PROBE_MS = 3500;
const PEER_DESTROY_COOLDOWN_MS = 600;
const AUTO_RECONNECT_ATTEMPTS = 3;

export class PeerManager {
  private peer: Peer | null = null;
  private connections: Map<string, DataConnection> = new Map();
  /** Authoritative connection per seat index on host (prevents stale close clobbering) */
  private slotConnections: Map<number, DataConnection> = new Map();
  private peerLastSeen: Map<string, number> = new Map();
  private callbacks: PeerManagerCallbacks;
  private _isHost = false;
  private _roomCode = '';
  private _playerName = 'Player';
  private _playerIndex = 0;
  private _resumeKey = '';
  private _status: ConnectionStatus = 'disconnected';
  private lobby: LobbyState | null = null;
  private hostConnection: DataConnection | null = null;
  private lastHostSeen = 0;
  private gameInProgress = false;
  private lastGameState: GameState | null = null;
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private probeTimer: ReturnType<typeof setTimeout> | null = null;
  private signalingRecoveryTimer: ReturnType<typeof setTimeout> | null = null;
  /** Incremented ONLY in hardReset() to cancel outer createRoom/joinRoom loops */
  private resetVersion = 0;
  /** Incremented per openHostPeer / joinOnce attempt */
  private generation = 0;
  private resetChain: Promise<void> = Promise.resolve();
  private pendingRename: string | null = null;
  private pendingAbort: (() => void) | null = null;
  private reconnecting = false;
  private lifecycleAttached = false;

  constructor(callbacks: PeerManagerCallbacks) {
    this.callbacks = callbacks;
  }

  updateCallbacks(callbacks: Partial<PeerManagerCallbacks>) {
    this.callbacks = { ...this.callbacks, ...callbacks };
  }

  get isHost() {
    return this._isHost;
  }
  get roomCode() {
    return this._roomCode;
  }
  get playerIndex() {
    return this._playerIndex;
  }
  get peerId() {
    return this.peer?.id ?? '';
  }
  get resumeKey() {
    return this._resumeKey;
  }
  get isGameInProgress() {
    return this.gameInProgress;
  }
  get status(): ConnectionStatus {
    return this._status;
  }
  get isConnected(): boolean {
    if (this._isHost) {
      return Boolean(this.peer && !this.peer.destroyed && !this.peer.disconnected);
    }
    return Boolean(this.hostConnection && this.hostConnection.open);
  }

  private setStatus(status: ConnectionStatus) {
    if (this._status === status) return;
    this._status = status;
    this.callbacks.onStatusChange(status);
  }

  /** Immutable lobby snapshot so React always sees a new reference */
  private snapshotLobby(): LobbyState | null {
    if (!this.lobby) return null;
    return {
      roomCode: this.lobby.roomCode,
      hostName: this.lobby.hostName,
      maxPlayers: this.lobby.maxPlayers,
      slots: this.lobby.slots.map(s => ({ ...s })),
    };
  }

  /** Replace lobby with a cloned copy after in-place edits */
  private commitLobby(): LobbyState | null {
    const snap = this.snapshotLobby();
    this.lobby = snap;
    return snap;
  }

  /** Attach foreground/network recovery listeners (critical for iOS & Android PWAs) */
  private attachLifecycleListeners() {
    if (this.lifecycleAttached || typeof window === 'undefined') return;
    this.lifecycleAttached = true;
    document.addEventListener('visibilitychange', this.handleForegroundResume);
    window.addEventListener('online', this.handleForegroundResume);
    window.addEventListener('pageshow', this.handleForegroundResume);
  }

  private detachLifecycleListeners() {
    if (!this.lifecycleAttached || typeof window === 'undefined') return;
    this.lifecycleAttached = false;
    document.removeEventListener('visibilitychange', this.handleForegroundResume);
    window.removeEventListener('online', this.handleForegroundResume);
    window.removeEventListener('pageshow', this.handleForegroundResume);
  }

  private handleForegroundResume = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    if (!this._roomCode) return;

    if (this._isHost) {
      void this.ensureHostSignaling();
      // Ping connected clients right away to detect any channels dropped while backgrounded
      const ping: NetworkMessage = { type: 'ping', payload: {} };
      for (const conn of this.connections.values()) {
        this.send(conn, ping);
      }
      return;
    }

    // Guest: verify host channel is actually alive after returning from background / Messages
    if (this.reconnecting) return;
    if (!this.hostConnection || !this.hostConnection.open) {
      void this.autoReconnectGuest();
      return;
    }

    // Channel claims open, but iOS/Android often leaves half-open RTC channels after app switch.
    // Send a probe ping and require activity within FOREGROUND_PROBE_MS.
    const probeStartedAt = Date.now();
    this.send(this.hostConnection, { type: 'ping', payload: {} });
    if (this.probeTimer) clearTimeout(this.probeTimer);
    this.probeTimer = setTimeout(() => {
      this.probeTimer = null;
      if (this._isHost || this.reconnecting || !this._roomCode) return;
      if (this.lastHostSeen < probeStartedAt) {
        void this.autoReconnectGuest();
      }
    }, FOREGROUND_PROBE_MS);
  };

  /** Ensure host peer is attached to signaling so new/rejoining guests can find the room. */
  private async ensureHostSignaling(): Promise<void> {
    if (!this._isHost || !this._roomCode || !this.lobby) return;
    const peer = this.peer;

    if (peer && !peer.destroyed) {
      if (!peer.disconnected) {
        this.setStatus('connected');
        return;
      }
      this.setStatus('reconnecting');
      try {
        peer.reconnect();
      } catch {
        /* fall through to reopen check */
      }

      if (this.signalingRecoveryTimer) clearTimeout(this.signalingRecoveryTimer);
      const gen = this.generation;
      this.signalingRecoveryTimer = setTimeout(() => {
        this.signalingRecoveryTimer = null;
        if (gen !== this.generation || !this._isHost || !this._roomCode) return;
        if (!this.peer || this.peer.destroyed || this.peer.disconnected) {
          void this.reopenHostPeerInPlace();
        }
      }, 4500);
      return;
    }

    await this.reopenHostPeerInPlace();
  }

  /** Re-register the SAME host room code on signaling without dropping lobby/game state. */
  private async reopenHostPeerInPlace(): Promise<void> {
    if (!this._isHost || !this._roomCode || !this.lobby || this.reconnecting) return;
    this.reconnecting = true;
    this.setStatus('reconnecting');
    const code = this._roomCode;
    const peerId = hostPeerId(code);

    try {
      await this.destroyPeerOnly();
      if (!this._isHost || this._roomCode !== code) return;
      if (this.lobby) {
        for (const slot of this.lobby.slots) {
          if (slot.index !== 0 && slot.type === 'human') {
            slot.connected = false;
          }
        }
        this.broadcastLobbyUpdate();
      }
      await this.openHostPeer(peerId);
      this.setStatus('connected');
      this.startKeepalive();
    } catch (err) {
      if (!(err instanceof ConnectionCancelledError)) {
        this.setStatus('disconnected');
        this.callbacks.onError(
          `Signaling interrupted (${peerErrorMessage(err)}). Tap Reconnect to restore room ${code}.`,
        );
      }
    } finally {
      this.reconnecting = false;
    }
  }

  /** Create a new room as host */
  async createRoom(playerName: string): Promise<string> {
    await this.hardReset();
    const rv = this.resetVersion;
    this._isHost = true;
    this._playerIndex = 0;
    this._playerName = playerName.trim() || 'Player';
    this.setStatus('connecting');

    let lastErr: unknown;
    for (let attempt = 1; attempt <= HOST_ID_ATTEMPTS; attempt++) {
      if (rv !== this.resetVersion) throw new ConnectionCancelledError();
      this._roomCode = generateRoomCode();
      const peerId = hostPeerId(this._roomCode);
      try {
        await this.openHostPeer(peerId);
        if (rv !== this.resetVersion) throw new ConnectionCancelledError();
        this.lobby = createLobby(this._roomCode, this._playerName);
        this._resumeKey = this.lobby.slots[0]?.resumeKey ?? '';
        this.setStatus('connected');
        this.callbacks.onLobbyUpdate(this.commitLobby() ?? this.lobby);
        this.attachLifecycleListeners();
        this.startKeepalive();
        return this._roomCode;
      } catch (err) {
        if (err instanceof ConnectionCancelledError) throw err;
        lastErr = err;
        const type = peerErrorType(err);
        await this.destroyPeerOnly();
        if (rv !== this.resetVersion) throw new ConnectionCancelledError();
        if (type === 'unavailable-id' || type === 'network' || type === 'server-error') {
          await sleep(500 * attempt);
          continue;
        }
        break;
      }
    }

    if (rv !== this.resetVersion) throw new ConnectionCancelledError();
    this.setStatus('error');
    const msg = peerErrorMessage(lastErr) || 'Could not open a table. Try again.';
    this.callbacks.onError(
      `Host error: ${msg}. Signaling may be busy — wait a few seconds and host again.`,
    );
    throw lastErr instanceof Error ? lastErr : new Error(msg);
  }

  private openHostPeer(peerId: string): Promise<void> {
    const gen = ++this.generation;
    return new Promise((resolve, reject) => {
      let settled = false;
      const settle = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.pendingAbort === abort) this.pendingAbort = null;
        fn();
      };

      const abort = () => {
        settle(() => reject(new ConnectionCancelledError()));
      };
      this.pendingAbort = abort;

      const timer = setTimeout(() => {
        settle(() => reject(new Error('Host signaling timed out - check your connection.')));
      }, HOST_OPEN_TIMEOUT_MS);

      const peer = new Peer(peerId, buildPeerOptions());
      this.peer = peer;

      peer.on('open', () => {
        if (gen !== this.generation) {
          settle(() => reject(new ConnectionCancelledError()));
          return;
        }
        if (settled) {
          // Reconnected to signaling after a temporary drop
          this.setStatus('connected');
          return;
        }
        settle(() => resolve());
      });

      peer.on('connection', conn => {
        if (gen !== this.generation) {
          conn.close();
          return;
        }
        this.handleIncomingConnection(conn);
      });

      peer.on('disconnected', () => {
        if (gen !== this.generation || !peer || peer.destroyed) return;
        if (settled) {
          this.setStatus('reconnecting');
          try {
            peer.reconnect();
          } catch {
            /* keepalive / foreground resume will recover */
          }
        }
      });

      peer.on('error', err => {
        if (!settled) {
          settle(() => reject(err));
        } else if (peerErrorType(err) !== 'peer-unavailable') {
          this.callbacks.onError(`Host connection hiccup: ${peerErrorMessage(err)}`);
        }
      });
    });
  }

  /** Join an existing room as client (optional seat key to reclaim a disconnected hand) */
  async joinRoom(roomCode: string, playerName: string, resumeKey?: string): Promise<void> {
    await this.hardReset();
    this._isHost = false;
    this._roomCode = roomCode.trim().toUpperCase();
    this._playerName = playerName.trim() || 'Player';
    this._resumeKey = resumeKey?.trim().toUpperCase() || '';
    await this.connectToHost({ isReconnect: false });
  }

  /** Manual or foreground reconnect for either host or guest. */
  async reconnect(): Promise<void> {
    if (!this._roomCode) return;
    if (this._isHost) {
      await this.ensureHostSignaling();
      return;
    }
    await this.connectToHost({ isReconnect: true });
  }

  private async autoReconnectGuest(): Promise<void> {
    if (this._isHost || this.reconnecting || !this._roomCode) return;
    // Brief jittered pause before auto-reconnecting so transient closes never tight-loop
    const rv = this.resetVersion;
    await sleep(350);
    if (rv !== this.resetVersion || this._isHost || this.reconnecting || !this._roomCode) return;
    try {
      await this.connectToHost({ isReconnect: true });
    } catch {
      /* connectToHost already updated status and error */
    }
  }

  private async connectToHost(options: { isReconnect: boolean }): Promise<void> {
    if (this.reconnecting && options.isReconnect) return;
    const isReconnect = options.isReconnect;
    if (isReconnect) this.reconnecting = true;

    const rv = this.resetVersion;
    const code = this._roomCode;
    const name = this._playerName;
    const resumeKey = this._resumeKey || undefined;
    const maxAttempts = isReconnect ? AUTO_RECONNECT_ATTEMPTS : JOIN_ATTEMPTS;

    this.setStatus(isReconnect ? 'reconnecting' : 'connecting');

    let lastErr: unknown;
    let reusePeer = false;

    try {
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (rv !== this.resetVersion) throw new ConnectionCancelledError();
        try {
          await this.joinOnce(code, name, resumeKey, reusePeer);
          if (rv !== this.resetVersion) throw new ConnectionCancelledError();
          this.attachLifecycleListeners();
          this.startKeepalive();
          this.flushPendingRename();
          return;
        } catch (err) {
          if (err instanceof ConnectionCancelledError) throw err;
          if (rv !== this.resetVersion) throw new ConnectionCancelledError();
          if (err instanceof JoinRejectedError) {
            this.setStatus('error');
            this.callbacks.onError(err.message);
            throw err;
          }
          lastErr = err;
          // Recreate peer on final attempt or if signaling itself errored
          const type = peerErrorType(err);
          const canReuse =
            attempt < maxAttempts - 1 &&
            type !== 'network' &&
            type !== 'server-error' &&
            this.closeHostConnectionOnly();
          reusePeer = canReuse;
          if (!reusePeer) await this.destroyPeerOnly();
          if (rv !== this.resetVersion) throw new ConnectionCancelledError();
          if (attempt < maxAttempts) {
            await sleep(800 * attempt);
          }
        }
      }

      if (rv !== this.resetVersion) throw new ConnectionCancelledError();
      this.setStatus(isReconnect ? 'disconnected' : 'error');
      const msg =
        lastErr instanceof Error
          ? lastErr.message
          : peerErrorMessage(lastErr) || 'Could not join - check the code and try again.';
      this.callbacks.onError(
        isReconnect
          ? `Could not reconnect to room ${code}: ${msg}`
          : `${msg} Check the room code and make sure the host’s screen is awake, then tap Join again.`,
      );
      throw lastErr instanceof Error ? lastErr : new Error(msg);
    } finally {
      if (isReconnect) this.reconnecting = false;
    }
  }

  private joinOnce(
    roomCode: string,
    playerName: string,
    resumeKey: string | undefined,
    reusePeer: boolean,
  ): Promise<void> {
    const gen = reusePeer ? this.generation : ++this.generation;
    const hostId = hostPeerId(roomCode);

    return new Promise((resolve, reject) => {
      let settled = false;
      let iceFailTimer: ReturnType<typeof setTimeout> | null = null;
      let activePeer: Peer | null = null;

      const onPeerError = (err: unknown) => {
        const type = peerErrorType(err);
        if (type === 'peer-unavailable') {
          settle(() =>
            reject(
              new Error(`Room "${roomCode}" not found. Check the code and ask the host to keep their screen open.`),
            ),
          );
        } else if (type === 'network' || type === 'webrtc' || type === 'server-error') {
          settle(() =>
            reject(
              new Error(
                'Could not reach the table (network / relay). Wait a few seconds and try again.',
              ),
            ),
          );
        } else if (!settled) {
          settle(() => reject(err instanceof Error ? err : new Error(peerErrorMessage(err))));
        }
      };

      const settle = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (iceFailTimer) {
          clearTimeout(iceFailTimer);
          iceFailTimer = null;
        }
        if (activePeer) {
          try {
            activePeer.off('error', onPeerError);
          } catch {
            /* ignore */
          }
        }
        if (this.pendingAbort === abort) this.pendingAbort = null;
        fn();
      };

      const abort = () => {
        settle(() => reject(new ConnectionCancelledError()));
      };
      this.pendingAbort = abort;

      const timer = setTimeout(() => {
        settle(() =>
          reject(
            new Error(
              'Connection timed out. Check the room code and that the host is online.',
            ),
          ),
        );
      }, JOIN_TIMEOUT_MS);

      const startConnect = (peer: Peer) => {
        if (settled || gen !== this.generation) {
          settle(() => reject(new ConnectionCancelledError()));
          return;
        }
        activePeer = peer;
        // Always bind per-attempt error handler, even when reusing a Peer instance.
        peer.on('error', onPeerError);

        const conn = peer.connect(hostId, {
          reliable: true,
          serialization: 'json',
        });

        // Fast-fail if WebRTC ICE enters 'failed' instead of waiting the full timeout.
        const pc = (conn as DataConnection & { peerConnection?: RTCPeerConnection }).peerConnection;
        if (pc) {
          const onIceChange = () => {
            if (settled) return;
            if (pc.iceConnectionState === 'failed') {
              if (!iceFailTimer) {
                iceFailTimer = setTimeout(() => {
                  settle(() =>
                    reject(new Error('Direct/relay connection failed on this network.')),
                  );
                }, 1500);
              }
            } else if (
              pc.iceConnectionState === 'connected' ||
              pc.iceConnectionState === 'completed'
            ) {
              if (iceFailTimer) {
                clearTimeout(iceFailTimer);
                iceFailTimer = null;
              }
            }
          };
          pc.addEventListener('iceconnectionstatechange', onIceChange);
        }

        conn.on('open', () => {
          if (settled || gen !== this.generation) {
            conn.close();
            return;
          }
          this.hostConnection = conn;
          this.connections.set(hostId, conn);
          this.lastHostSeen = Date.now();
          this.wireClientConnection(conn, settle, resolve, reject, playerName, resumeKey);
        });

        conn.on('error', err => {
          settle(() => reject(err instanceof Error ? err : new Error(peerErrorMessage(err))));
        });

        conn.on('close', () => {
          if (!settled) {
            settle(() => reject(new Error('Host closed the connection before join completed.')));
          }
        });
      };

      const existing = this.peer;
      if (reusePeer && existing && !existing.destroyed && !existing.disconnected) {
        startConnect(existing);
        return;
      }

      const peer = new Peer(buildPeerOptions());
      this.peer = peer;
      activePeer = peer;
      peer.on('error', onPeerError);

      peer.on('open', () => {
        if (settled || gen !== this.generation) return;
        // Remove initial listener before startConnect re-attaches it cleanly
        peer.off('error', onPeerError);
        startConnect(peer);
      });

      peer.on('disconnected', () => {
        if (gen === this.generation && peer && !peer.destroyed) {
          try {
            peer.reconnect();
          } catch {
            /* ignore */
          }
        }
      });
    });
  }

  private wireClientConnection(
    conn: DataConnection,
    settle: (fn: () => void) => void,
    resolve: () => void,
    reject: (err: Error) => void,
    playerName: string,
    resumeKey?: string,
  ) {
    let accepted = false;

    // Attach listeners BEFORE sending join_request so fast replies can never be missed.
    conn.on('data', data => {
      this.lastHostSeen = Date.now();
      const msg = data as NetworkMessage;
      if (msg.type === 'join_accepted') {
        accepted = true;
        this.handleMessage(msg, conn);
        settle(() => resolve());
        return;
      }
      if (msg.type === 'join_rejected') {
        if (!accepted) {
          settle(() => reject(new JoinRejectedError(msg.payload.reason)));
        } else {
          // Seat was intentionally revoked/superseded by host (e.g. resumed on another tab)
          this._roomCode = '';
          this.stopKeepalive();
          this.setStatus('disconnected');
          this.callbacks.onError(msg.payload.reason);
          try {
            conn.close();
          } catch {
            /* ignore */
          }
        }
        return;
      }
      this.handleMessage(msg, conn);
    });

    conn.on('close', () => {
      if (this.connections.get(conn.peer) === conn) {
        this.connections.delete(conn.peer);
      }
      if (this.hostConnection === conn) {
        this.hostConnection = null;
      }
      if (!accepted) {
        settle(() => reject(new Error('Connection to host closed.')));
        return;
      }
      // Live session dropped — try automatic reconnect if we weren't intentionally disconnected.
      if (this._roomCode && !this._isHost) {
        void this.autoReconnectGuest();
      }
    });

    this.send(conn, {
      type: 'join_request',
      payload: {
        playerName,
        resumeKey: resumeKey?.trim().toUpperCase() || undefined,
      },
    });
  }

  /** Handle incoming connection (host only) */
  private handleIncomingConnection(conn: DataConnection) {
    this.connections.set(conn.peer, conn);
    this.peerLastSeen.set(conn.peer, Date.now());

    conn.on('open', () => {
      this.connections.set(conn.peer, conn);
      this.peerLastSeen.set(conn.peer, Date.now());
    });

    conn.on('data', data => {
      this.peerLastSeen.set(conn.peer, Date.now());
      this.handleMessage(data as NetworkMessage, conn);
    });

    conn.on('close', () => {
      if (this.connections.get(conn.peer) === conn) {
        this.connections.delete(conn.peer);
        this.peerLastSeen.delete(conn.peer);
      }
      if (this.lobby) {
        // Match by authoritative DataConnection so a stale close never clobbers a rejoined seat!
        const slot = this.lobby.slots.find(
          s => this.slotConnections.get(s.index) === conn,
        );
        if (slot) {
          this.slotConnections.delete(slot.index);
          slot.connected = false;
          if (slot.type === 'human') {
            this.broadcastLobbyUpdate();
            if (this.gameInProgress) {
              this.callbacks.onPlayerDisconnected?.(slot.index);
            }
          } else {
            this.broadcastLobbyUpdate();
          }
        }
      }
    });

    conn.on('error', () => {
      /* close handler cleans up */
    });
  }

  /** Handle incoming message */
  private handleMessage(msg: NetworkMessage, conn: DataConnection) {
    switch (msg.type) {
      case 'join_request':
        this.handleJoinRequest(msg.payload.playerName, conn, msg.payload.resumeKey);
        break;

      case 'rename_self':
        this.handleRenameSelf(conn, msg.payload.playerName);
        break;

      case 'join_accepted':
        this._playerIndex = msg.payload.playerIndex;
        this.lobby = {
          ...msg.payload.lobbyState,
          slots: msg.payload.lobbyState.slots.map(s => ({ ...s })),
        };
        if (msg.payload.resumeKey) this._resumeKey = msg.payload.resumeKey;
        this.setStatus('connected');
        this.callbacks.onLobbyUpdate(this.lobby);
        this.flushPendingRename();
        break;

      case 'join_rejected':
        this.callbacks.onError(msg.payload.reason);
        break;

      case 'lobby_update':
        this.lobby = {
          ...msg.payload,
          slots: msg.payload.slots.map(s => ({ ...s })),
        };
        {
          const mine = this.lobby.slots[this._playerIndex];
          if (mine?.resumeKey) this._resumeKey = mine.resumeKey;
        }
        this.callbacks.onLobbyUpdate(this.lobby);
        break;

      case 'game_start':
        this.gameInProgress = true;
        this.callbacks.onGameStart(
          deserializeGameState(msg.payload.gameState),
          this._playerIndex,
        );
        break;

      case 'game_state_sync':
        this.gameInProgress = true;
        this.callbacks.onGameStateSync(deserializeGameState(msg.payload.gameState));
        break;

      case 'game_action': {
        const seat = this.seatIndexForConnection(conn);
        if (seat === null) break;
        this.callbacks.onGameAction(msg, seat);
        break;
      }

      case 'charleston_tiles': {
        const seat = this.seatIndexForConnection(conn);
        if (seat === null) break;
        this.callbacks.onCharlestonTiles(seat, msg.payload.tileIds);
        break;
      }

      case 'charleston_control': {
        const seat = this.seatIndexForConnection(conn);
        if (seat === null) break;
        this.callbacks.onCharlestonControl?.(msg.payload.kind, seat);
        break;
      }

      case 'chat':
        this.callbacks.onChat(msg.payload.playerName, msg.payload.message);
        break;

      case 'ping':
        this.send(conn, { type: 'pong', payload: {} });
        break;

      case 'pong':
        break;
    }
  }

  /** Bind a DataConnection to a seat, cleanly retiring any older connection on that seat. */
  private attachSlotConnection(slot: LobbySlot, conn: DataConnection) {
    const prev = this.slotConnections.get(slot.index);
    this.slotConnections.set(slot.index, conn);
    slot.peerId = conn.peer;
    slot.connected = true;
    this.connections.set(conn.peer, conn);
    this.peerLastSeen.set(conn.peer, Date.now());
    if (prev && prev !== conn) {
      // Tell the superseded client so it doesn't auto-reconnect and fight the new tab
      this.send(prev, {
        type: 'join_rejected',
        payload: { reason: 'Your seat was resumed on another tab or device.' },
      });
      setTimeout(() => {
        try {
          prev.close();
        } catch {
          /* ignore */
        }
      }, 20);
    }
  }

  /** Handle join request (host only) */
  private handleJoinRequest(playerName: string, conn: DataConnection, resumeKey?: string) {
    if (!this.lobby || !this._isHost) return;

    const cleanName = playerName.trim() || 'Player';
    const key = resumeKey?.trim().toUpperCase();
    const nameLower = cleanName.toLowerCase();

    // Mid-game rejoin: seat key preferred (even if old socket hasn't noticed disconnect yet!);
    // unique offline name match as family-friendly fallback.
    if (this.gameInProgress) {
      let reclaim = key
        ? this.lobby.slots.find(
            s =>
              s.index !== 0 &&
              s.resumeKey?.toUpperCase() === key &&
              (s.type === 'human' || !s.connected),
          )
        : undefined;

      if (!reclaim && nameLower) {
        const nameMatches = this.lobby.slots.filter(
          s =>
            s.index !== 0 &&
            s.type === 'human' &&
            !s.connected &&
            s.playerName.trim().toLowerCase() === nameLower,
        );
        if (nameMatches.length === 1) reclaim = nameMatches[0];
      }

      if (reclaim) {
        reclaim.type = 'human';
        reclaim.playerName = cleanName;
        this.attachSlotConnection(reclaim, conn);
        const snap = this.commitLobby() ?? this.lobby;
        this.send(conn, {
          type: 'join_accepted',
          payload: {
            playerIndex: reclaim.index,
            lobbyState: snap,
            resumeKey: reclaim.resumeKey,
          },
        });
        this.broadcastLobbyUpdate();
        // Flip seat back to human in App BEFORE sending state so client gets the human view
        this.callbacks.onPlayerRejoined?.(reclaim.index, reclaim.playerName);
        if (this.lastGameState) {
          const view = serializeGameStateForViewer(this.lastGameState, reclaim.index);
          this.send(conn, {
            type: 'game_start',
            payload: { gameState: view },
          });
        }
        return;
      }

      this.send(conn, {
        type: 'join_rejected',
        payload: {
          reason: key
            ? 'Could not find that seat. Check the room code and seat key, or ask the host.'
            : 'Game already started. Enter the same name you used, or your seat key from Settings.',
        },
      });
      return;
    }

    // Lobby rejoin: reclaim a matching seat (same seat key, or offline human with same name)
    {
      let reclaim = key
        ? this.lobby.slots.find(
            s =>
              s.index !== 0 &&
              s.type === 'human' &&
              s.resumeKey?.toUpperCase() === key,
          )
        : undefined;
      if (!reclaim && nameLower) {
        const nameMatches = this.lobby.slots.filter(
          s =>
            s.index !== 0 &&
            s.type === 'human' &&
            !s.connected &&
            s.playerName.trim().toLowerCase() === nameLower,
        );
        if (nameMatches.length === 1) reclaim = nameMatches[0];
      }
      if (reclaim) {
        reclaim.playerName = cleanName;
        if (!reclaim.resumeKey) reclaim.resumeKey = generateResumeKey();
        this.attachSlotConnection(reclaim, conn);
        const snap = this.commitLobby() ?? this.lobby;
        this.send(conn, {
          type: 'join_accepted',
          payload: {
            playerIndex: reclaim.index,
            lobbyState: snap,
            resumeKey: reclaim.resumeKey,
          },
        });
        this.broadcastLobbyUpdate();
        return;
      }
    }

    const aiSlot = this.lobby.slots.find(s => s.type === 'ai');
    if (!aiSlot) {
      const waiting = this.lobby.slots.some(s => s.type === 'human' && !s.connected);
      this.send(conn, {
        type: 'join_rejected',
        payload: {
          reason: waiting
            ? 'Table is full, but someone is reconnecting. Use the same name you used before, or ask the host.'
            : 'Room is full - ask the host to free a seat.',
        },
      });
      return;
    }

    aiSlot.type = 'human';
    aiSlot.playerName = cleanName;
    aiSlot.ready = true;
    aiSlot.resumeKey = generateResumeKey();
    this.attachSlotConnection(aiSlot, conn);

    const snap = this.commitLobby() ?? this.lobby;
    this.send(conn, {
      type: 'join_accepted',
      payload: {
        playerIndex: aiSlot.index,
        lobbyState: snap,
        resumeKey: aiSlot.resumeKey,
      },
    });

    this.broadcastLobbyUpdate();
  }

  /** Update a lobby slot (host only) */
  updateSlot(index: number, updates: Partial<LobbySlot>) {
    if (!this.lobby || !this._isHost) return;
    const slot = this.lobby.slots[index];
    if (slot) {
      Object.assign(slot, updates);
      this.broadcastLobbyUpdate();
    }
  }

  /** Host or guest: change this player's lobby / table name (no-op if unchanged). */
  renameSelf(playerName: string) {
    const name = playerName.trim() || 'Player';
    this._playerName = name;
    const currentSlotName = this.lobby?.slots[this._playerIndex]?.playerName;
    if (currentSlotName === name) {
      this.pendingRename = null;
      return;
    }
    this.pendingRename = name;
    this.flushPendingRename();
  }

  private flushPendingRename() {
    const name = this.pendingRename;
    if (!name) return;
    if (this._isHost) {
      const current = this.lobby?.slots[this._playerIndex]?.playerName;
      if (this.lobby && current !== name) {
        this.lobby.hostName = name;
        this.updateSlot(this._playerIndex, { playerName: name });
        this.callbacks.onPlayerRenamed?.(this._playerIndex, name);
      }
      this.pendingRename = null;
      return;
    }
    if (this.hostConnection?.open && this.lobby) {
      const current = this.lobby.slots[this._playerIndex]?.playerName;
      if (current !== name) {
        this.send(this.hostConnection, { type: 'rename_self', payload: { playerName: name } });
      }
      this.pendingRename = null;
    }
  }

  private handleRenameSelf(conn: DataConnection, playerName: string) {
    if (!this._isHost || !this.lobby) return;
    const idx = this.seatIndexForConnection(conn);
    if (idx == null) return;
    const name = playerName.trim();
    if (!name) return;
    const slot = this.lobby.slots[idx];
    if (!slot || slot.playerName === name) return;
    this.updateSlot(idx, { playerName: name });
    this.callbacks.onPlayerRenamed?.(idx, name);
  }

  /**
   * Host: turn an offline / open seat into AI so the group can start or continue.
   */
  fillSeatWithAI(index: number, difficulty: Difficulty = 'medium') {
    if (!this.lobby || !this._isHost) return;
    const slot = this.lobby.slots[index];
    if (!slot || slot.index === 0) return;
    const oldConn = this.slotConnections.get(index);
    this.slotConnections.delete(index);
    if (oldConn) {
      try {
        oldConn.close();
      } catch {
        /* ignore */
      }
    }
    const prior = slot.playerName?.trim() || `Player ${index + 1}`;
    slot.type = 'ai';
    slot.difficulty = difficulty;
    slot.connected = true;
    slot.ready = true;
    slot.peerId = undefined;
    slot.resumeKey = undefined;
    slot.playerName = prior.toLowerCase().startsWith('ai') ? prior : `AI for ${prior}`;
    this.broadcastLobbyUpdate();
  }

  private broadcastLobbyUpdate() {
    if (!this.lobby) return;
    const snap = this.commitLobby();
    if (!snap) return;
    this.callbacks.onLobbyUpdate(snap);
    this.broadcast({ type: 'lobby_update', payload: snap });
  }

  startGame(gameState: GameState) {
    if (!this._isHost) return;
    this.gameInProgress = true;
    this.lastGameState = gameState;
    if (this.lobby) {
      for (const slot of this.lobby.slots) {
        if (slot.type === 'human' && !slot.resumeKey) {
          slot.resumeKey = generateResumeKey();
        }
      }
      this._resumeKey = this.lobby.slots[this._playerIndex]?.resumeKey ?? this._resumeKey;
      this.broadcastLobbyUpdate();
    }
    this.sendViewToAll(gameState, 'game_start');
  }

  sendCharlestonControl(kind: 'skip_pass' | 'skip_rest'): boolean {
    const msg: NetworkMessage = { type: 'charleston_control', payload: { kind } };
    if (this._isHost) {
      this.callbacks.onCharlestonControl?.(kind, this._playerIndex);
      return true;
    }
    return this.sendToHostOrReconnect(msg);
  }

  syncGameState(gameState: GameState) {
    if (!this._isHost) return;
    this.lastGameState = gameState;
    this.sendViewToAll(gameState, 'game_state_sync');
  }

  private sendViewToAll(gameState: GameState, type: 'game_start' | 'game_state_sync') {
    if (!this.lobby) return;
    for (const slot of this.lobby.slots) {
      if (slot.type !== 'human' || !slot.connected) continue;
      if (slot.index === this._playerIndex) continue;
      const conn = this.slotConnections.get(slot.index) ?? (slot.peerId ? this.connections.get(slot.peerId) : undefined);
      if (!conn) continue;
      const view = serializeGameStateForViewer(gameState, slot.index);
      this.send(conn, { type, payload: { gameState: view } });
    }
  }

  private seatIndexForConnection(conn: DataConnection): number | null {
    if (!this.lobby) return null;
    for (const [seatIdx, slotConn] of this.slotConnections.entries()) {
      if (slotConn === conn) {
        const slot = this.lobby.slots[seatIdx];
        if (slot?.connected) return seatIdx;
      }
    }
    const slot = this.lobby.slots.find(s => s.peerId === conn.peer && s.connected);
    return slot ? slot.index : null;
  }

  seatIndexForPeer(peerId: string): number | null {
    if (!this.lobby) return null;
    const slot = this.lobby.slots.find(s => s.peerId === peerId && s.connected);
    return slot ? slot.index : null;
  }

  private sendToHostOrReconnect(msg: NetworkMessage): boolean {
    if (this.hostConnection && this.hostConnection.open) {
      return this.send(this.hostConnection, msg);
    }
    if (!this._isHost && this._roomCode) {
      void this.autoReconnectGuest();
    }
    return false;
  }

  sendAction(action: NetworkMessage & { type: 'game_action' }): boolean {
    if (this._isHost) return true;
    return this.sendToHostOrReconnect(action);
  }

  sendCharlestonTiles(playerIndex: number, tileIds: number[]): boolean {
    const msg: NetworkMessage = {
      type: 'charleston_tiles',
      payload: { playerIndex, tileIds },
    };
    if (this._isHost) {
      this.callbacks.onCharlestonTiles(playerIndex, tileIds);
      return true;
    }
    return this.sendToHostOrReconnect(msg);
  }

  sendChat(playerName: string, message: string) {
    const msg: NetworkMessage = { type: 'chat', payload: { playerName, message } };
    if (this._isHost) {
      this.broadcast(msg);
      this.callbacks.onChat(playerName, message);
    } else if (this.hostConnection) {
      this.send(this.hostConnection, msg);
    }
  }

  private send(conn: DataConnection, msg: NetworkMessage): boolean {
    if (conn.open) {
      try {
        conn.send(msg);
        return true;
      } catch {
        /* channel may be mid-close */
      }
    }
    return false;
  }

  private broadcast(msg: NetworkMessage) {
    for (const conn of this.connections.values()) {
      this.send(conn, msg);
    }
  }

  private startKeepalive() {
    this.stopKeepalive();
    this.keepaliveTimer = setInterval(() => {
      const now = Date.now();
      const ping: NetworkMessage = { type: 'ping', payload: {} };

      if (this._isHost) {
        // Keep host registered on signaling server so new/rejoining guests can always reach it
        if (this.peer && !this.peer.destroyed && this.peer.disconnected) {
          try {
            this.peer.reconnect();
          } catch {
            /* ignore */
          }
        }
        for (const [peerId, conn] of Array.from(this.connections.entries())) {
          const lastSeen = this.peerLastSeen.get(peerId) ?? now;
          if (!conn.open || now - lastSeen > STALE_PEER_MS) {
            try {
              conn.close();
            } catch {
              /* ignore */
            }
            continue;
          }
          this.send(conn, ping);
        }
        return;
      }

      // Guest liveness check
      if (this.reconnecting) return;
      if (!this.hostConnection || !this.hostConnection.open || now - this.lastHostSeen > STALE_PEER_MS) {
        void this.autoReconnectGuest();
        return;
      }
      this.send(this.hostConnection, ping);
    }, KEEPALIVE_MS);
  }

  private stopKeepalive() {
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
    if (this.probeTimer) {
      clearTimeout(this.probeTimer);
      this.probeTimer = null;
    }
    if (this.signalingRecoveryTimer) {
      clearTimeout(this.signalingRecoveryTimer);
      this.signalingRecoveryTimer = null;
    }
  }

  /** Close guest→host data channel but keep the Peer for a retry. */
  private closeHostConnectionOnly(): boolean {
    this.stopKeepalive();
    for (const conn of this.connections.values()) {
      try {
        conn.close();
      } catch {
        /* ignore */
      }
    }
    this.connections.clear();
    this.slotConnections.clear();
    this.peerLastSeen.clear();
    this.hostConnection = null;
    return Boolean(this.peer && !this.peer.destroyed && !this.peer.disconnected);
  }

  private async destroyPeerOnly() {
    this.stopKeepalive();
    for (const conn of this.connections.values()) {
      try {
        conn.close();
      } catch {
        /* ignore */
      }
    }
    this.connections.clear();
    this.slotConnections.clear();
    this.peerLastSeen.clear();
    this.hostConnection = null;
    const peer = this.peer;
    this.peer = null;
    if (peer) {
      try {
        peer.destroy();
      } catch {
        /* ignore */
      }
      await sleep(PEER_DESTROY_COOLDOWN_MS);
    }
  }

  private async hardReset() {
    // Abort any in-flight connect/host attempt immediately so callers don't hang
    const abort = this.pendingAbort;
    this.pendingAbort = null;
    abort?.();

    const run = async () => {
      this.resetVersion += 1;
      this.generation += 1;
      this.stopKeepalive();
      this.detachLifecycleListeners();
      this.pendingRename = null;
      this.reconnecting = false;
      this._roomCode = '';
      await this.destroyPeerOnly();
      this.lobby = null;
      this._isHost = false;
      this._resumeKey = '';
      this._playerIndex = 0;
      this.gameInProgress = false;
      this.lastGameState = null;
    };
    this.resetChain = this.resetChain.then(run, run);
    await this.resetChain;
  }

  /** Disconnect and clean up */
  disconnect() {
    void this.hardReset().then(() => {
      this.setStatus('disconnected');
    });
  }

  getLobby(): LobbyState | null {
    return this.lobby;
  }
}
