import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createGame, dealTiles } from '../src/engine/game';
import { resolveCharlestonSelections, applyCharlestonPass } from '../src/game/charleston-flow';
import { isJoker } from '../src/engine/tiles';
import type { GameState } from '../src/engine/types';
import type { NetworkMessage } from '../src/network/protocol';

// ============================================================
// In-memory PeerJS mock broker to test full Host <-> Guest flows
// ============================================================

const {
  MockPeer,
  mockRegistry,
  resetBroker,
  setFailConnectAttempts,
} = vi.hoisted(() => {
  type Handler = (...args: unknown[]) => void;

  class Emitter {
    private listeners = new Map<string, Set<Handler>>();

    on(event: string, fn: Handler) {
      if (!this.listeners.has(event)) this.listeners.set(event, new Set());
      this.listeners.get(event)!.add(fn);
      return this;
    }

    off(event: string, fn: Handler) {
      this.listeners.get(event)?.delete(fn);
      return this;
    }

    emit(event: string, ...args: unknown[]) {
      for (const fn of Array.from(this.listeners.get(event) ?? [])) {
        fn(...args);
      }
    }
  }

  class MockDataConnection extends Emitter {
    peer: string;
    open = false;
    counterpart: MockDataConnection | null = null;
    sentMessages: NetworkMessage[] = [];

    constructor(remotePeerId: string) {
      super();
      this.peer = remotePeerId;
    }

    send(data: NetworkMessage) {
      if (!this.open) return;
      this.sentMessages.push(data);
      const other = this.counterpart;
      if (other && other.open) {
        queueMicrotask(() => {
          if (other.open) other.emit('data', data);
        });
      }
    }

    close() {
      if (!this.open) return;
      this.open = false;
      this.emit('close');
      const other = this.counterpart;
      if (other && other.open) {
        other.open = false;
        queueMicrotask(() => other.emit('close'));
      }
    }
  }

  const registry = new Map<string, MockPeerImpl>();
  let nextAutoPeerId = 1;
  let failConnectAttemptsLeft = 0;

  class MockPeerImpl extends Emitter {
    id: string;
    destroyed = false;
    disconnected = false;
    reconnectCalls = 0;

    constructor(idOrOpts?: string | Record<string, unknown>, _opts?: Record<string, unknown>) {
      super();
      this.id = typeof idOrOpts === 'string' ? idOrOpts : `guest-peer-${nextAutoPeerId++}`;

      queueMicrotask(() => {
        if (this.destroyed) return;
        if (registry.has(this.id)) {
          this.emit('error', { type: 'unavailable-id', message: 'ID taken' });
          return;
        }
        registry.set(this.id, this);
        this.emit('open', this.id);
      });
    }

    connect(targetId: string) {
      const clientConn = new MockDataConnection(targetId);

      queueMicrotask(() => {
        if (this.destroyed) return;
        if (failConnectAttemptsLeft > 0) {
          failConnectAttemptsLeft -= 1;
          this.emit('error', { type: 'peer-unavailable', message: 'Could not connect to peer' });
          return;
        }
        const hostPeer = registry.get(targetId);
        if (!hostPeer || hostPeer.destroyed || hostPeer.disconnected) {
          this.emit('error', { type: 'peer-unavailable', message: 'Peer unavailable' });
          return;
        }
        const hostConn = new MockDataConnection(this.id);
        clientConn.counterpart = hostConn;
        hostConn.counterpart = clientConn;

        hostPeer.emit('connection', hostConn);

        queueMicrotask(() => {
          if (this.destroyed || hostPeer.destroyed) return;
          clientConn.open = true;
          hostConn.open = true;
          hostConn.emit('open');
          clientConn.emit('open');
        });
      });

      return clientConn;
    }

    reconnect() {
      this.reconnectCalls += 1;
      this.disconnected = false;
      queueMicrotask(() => {
        if (!this.destroyed) this.emit('open', this.id);
      });
    }

    destroy() {
      this.destroyed = true;
      if (registry.get(this.id) === this) {
        registry.delete(this.id);
      }
    }
  }

  return {
    MockPeer: MockPeerImpl,
    mockRegistry: registry,
    resetBroker: () => {
      registry.clear();
      nextAutoPeerId = 1;
      failConnectAttemptsLeft = 0;
    },
    setFailConnectAttempts: (n: number) => {
      failConnectAttemptsLeft = n;
    },
  };
});

vi.mock('peerjs', () => ({
  default: MockPeer,
}));

// Import PeerManager AFTER vi.mock('peerjs')
import {
  PeerManager,
  JoinRejectedError,
  ConnectionCancelledError,
  type ConnectionStatus,
} from '../src/network/peer-manager';
import { navManager } from '../src/navigation';

function createCallbacks(overrides: Partial<ConstructorParameters<typeof PeerManager>[0]> = {}) {
  return {
    onStatusChange: vi.fn(),
    onLobbyUpdate: vi.fn(),
    onGameStart: vi.fn(),
    onGameStateSync: vi.fn(),
    onGameAction: vi.fn(),
    onCharlestonTiles: vi.fn(),
    onCharlestonControl: vi.fn(),
    onChat: vi.fn(),
    onError: vi.fn(),
    onPlayerDisconnected: vi.fn(),
    onPlayerRejoined: vi.fn(),
    onPlayerRenamed: vi.fn(),
    ...overrides,
  };
}

describe('Multiplayer PeerManager flows', () => {
  beforeEach(() => {
    resetBroker();
  });

  afterEach(() => {
    resetBroker();
  });

  it('hosts a table, joins a guest, syncs hidden hands on game start, and avoids rename loops', async () => {
    const hostCbs = createCallbacks();
    const guestCbs = createCallbacks();

    const host = new PeerManager(hostCbs);
    const guest = new PeerManager(guestCbs);

    const code = await host.createRoom('Alice');
    expect(code).toHaveLength(5);
    expect(host.isHost).toBe(true);
    expect(host.status).toBe('connected');

    await guest.joinRoom(code, 'Bob');
    expect(guest.status).toBe('connected');
    expect(guest.playerIndex).toBe(1);
    expect(guest.resumeKey).toHaveLength(4);

    // Wait one tick for lobby_update propagation
    await new Promise(r => setTimeout(r, 20));
    const hostLobby = host.getLobby()!;
    expect(hostLobby.slots.filter(s => s.type === 'human' && s.connected)).toHaveLength(2);

    // Calling renameSelf with the same name must NOT trigger extra lobby broadcasts
    const updatesBefore = hostCbs.onLobbyUpdate.mock.calls.length;
    host.renameSelf('Alice');
    guest.renameSelf('Bob');
    await new Promise(r => setTimeout(r, 20));
    expect(hostCbs.onLobbyUpdate.mock.calls.length).toBe(updatesBefore);

    // Start game: guest receives client-safe view with opponent hands masked
    const dealt = dealTiles(
      createGame({
        players: hostLobby.slots.map(s => ({
          name: s.playerName,
          type: s.type,
          difficulty: s.difficulty,
        })),
      }),
    );
    host.startGame(dealt);

    await new Promise(r => setTimeout(r, 20));
    expect(guestCbs.onGameStart).toHaveBeenCalledTimes(1);
    const [guestState, guestSeat] = guestCbs.onGameStart.mock.calls[0] as [GameState, number];
    expect(guestSeat).toBe(1);
    // Guest sees their own real tiles, but host's tiles are hidden ('?')
    expect(guestState.players[1]!.hand.every(t => t.label !== '?')).toBe(true);
    expect(guestState.players[0]!.hand.every(t => t.label === '?')).toBe(true);

    host.disconnect();
    guest.disconnect();
  });

  it('retries transient connect failures on reused peer without hanging and succeeds', async () => {
    const host = new PeerManager(createCallbacks());
    const guest = new PeerManager(createCallbacks());

    const code = await host.createRoom('Host');
    // Fail first 1 attempt with peer-unavailable, succeed on retry #2
    setFailConnectAttempts(1);

    await guest.joinRoom(code, 'Guest');
    expect(guest.status).toBe('connected');
    expect(guest.playerIndex).toBe(1);

    host.disconnect();
    guest.disconnect();
  });

  it('does NOT retry when host explicitly rejects a join (room full)', async () => {
    const host = new PeerManager(createCallbacks());
    const code = await host.createRoom('P1');

    const g2 = new PeerManager(createCallbacks());
    const g3 = new PeerManager(createCallbacks());
    const g4 = new PeerManager(createCallbacks());
    await g2.joinRoom(code, 'P2');
    await g3.joinRoom(code, 'P3');
    await g4.joinRoom(code, 'P4');

    const g5Cbs = createCallbacks();
    const g5 = new PeerManager(g5Cbs);

    const start = Date.now();
    await expect(g5.joinRoom(code, 'P5')).rejects.toBeInstanceOf(JoinRejectedError);
    // Must fail immediately without sleeping through 3 retry backoffs
    expect(Date.now() - start).toBeLessThan(700);

    host.disconnect();
    g2.disconnect();
    g3.disconnect();
    g4.disconnect();
    g5.disconnect();
  });

  it('cancels an in-flight join cleanly when disconnect() is called', async () => {
    const guest = new PeerManager(createCallbacks());
    setFailConnectAttempts(5);

    const joinPromise = guest.joinRoom('NOPE1', 'Guest');
    setTimeout(() => guest.disconnect(), 50);

    await expect(joinPromise).rejects.toBeInstanceOf(ConnectionCancelledError);
  });

  it('reclaims a mid-game seat with resumeKey and protects against stale socket close', async () => {
    const hostCbs = createCallbacks();
    const host = new PeerManager(hostCbs);
    const guest1 = new PeerManager(createCallbacks());

    const code = await host.createRoom('Host');
    await guest1.joinRoom(code, 'Sam');
    const seatKey = guest1.resumeKey;
    expect(seatKey).toHaveLength(4);

    const dealt = dealTiles(
      createGame({
        players: host.getLobby()!.slots.map(s => ({
          name: s.playerName,
          type: s.type,
          difficulty: s.difficulty,
        })),
      }),
    );
    host.startGame(dealt);
    await new Promise(r => setTimeout(r, 20));

    // Reconnect from a fresh PeerManager using seatKey BEFORE old socket notifies close
    const guest2Cbs = createCallbacks();
    const guest2 = new PeerManager(guest2Cbs);
    await guest2.joinRoom(code, 'Sam', seatKey);
    await new Promise(r => setTimeout(r, 30));

    expect(guest2.playerIndex).toBe(1);
    expect(hostCbs.onPlayerRejoined).toHaveBeenCalledWith(1, 'Sam');
    expect(guest2Cbs.onGameStart).toHaveBeenCalledTimes(1);

    // Even if old connection fires close now, slot 1 MUST stay connected!
    guest1.disconnect();
    await new Promise(r => setTimeout(r, 30));
    const slot1 = host.getLobby()!.slots[1]!;
    expect(slot1.connected).toBe(true);
    expect(hostCbs.onPlayerDisconnected).not.toHaveBeenCalled();

    host.disconnect();
    guest2.disconnect();
  });

  it('auto-reconnects a guest when connection drops mid-game', async () => {
    const statuses: ConnectionStatus[] = [];
    const host = new PeerManager(createCallbacks());
    const guest = new PeerManager(
      createCallbacks({
        onStatusChange: s => statuses.push(s),
      }),
    );

    const code = await host.createRoom('Host');
    await guest.joinRoom(code, 'Alex');
    const dealt = dealTiles(
      createGame({
        players: host.getLobby()!.slots.map(s => ({
          name: s.playerName,
          type: s.type,
          difficulty: s.difficulty,
        })),
      }),
    );
    host.startGame(dealt);
    await new Promise(r => setTimeout(r, 20));

    // Simulate network drop on guest's hostConnection
    const hostPeer = mockRegistry.get(`mahjon-${code}`)!;
    expect(hostPeer).toBeDefined();
    // Close guest's data connection directly via internal field for test simulation
    (guest as unknown as { hostConnection: { close: () => void } | null }).hostConnection?.close();

    // Wait for autoReconnectGuest (includes 350ms anti-loop delay)
    await new Promise(r => setTimeout(r, 550));
    expect(statuses).toContain('reconnecting');
    expect(guest.status).toBe('connected');
    expect(guest.playerIndex).toBe(1);

    host.disconnect();
    guest.disconnect();
  });

  it('advances multiplayer Charleston cleanly when a disconnected human becomes AI', () => {
    const state = dealTiles(
      createGame({
        players: [
          { name: 'Host', type: 'human' },
          { name: 'Guest', type: 'human' },
          { name: 'AI 3', type: 'ai', difficulty: 'medium' },
          { name: 'AI 4', type: 'ai', difficulty: 'medium' },
        ],
      }),
    );

    // Host picks 3 non-joker tiles; guest has not picked yet
    const hostPicks = state.players[0]!.hand.filter(t => !isJoker(t)).slice(0, 3).map(t => t.id);
    const selections = new Map<number, number[]>([[0, hostPicks]]);

    // Still waiting on human seat 1
    expect(resolveCharlestonSelections(state, selections)).toBeNull();

    // Seat 1 drops and AI takes over
    const afterTakeover: GameState = {
      ...state,
      players: state.players.map((p, i) =>
        i === 1 ? { ...p, type: 'ai', difficulty: 'medium' } : p,
      ),
    };

    const resolved = resolveCharlestonSelections(afterTakeover, selections);
    expect(resolved).not.toBeNull();
    const next = applyCharlestonPass(afterTakeover, resolved!);
    expect(next.phase).toBe('charleston_first_across');
  });
});

describe('NavigationManager back-gesture stack', () => {
  let pushStateSpy: ReturnType<typeof vi.fn>;
  let backSpy: ReturnType<typeof vi.fn>;
  let popListeners: Array<() => void> = [];
  let mockHistoryState: Record<string, unknown> | null = null;

  beforeEach(() => {
    navManager.resetForTests();
    popListeners = [];
    mockHistoryState = null;

    pushStateSpy = vi.fn((state: Record<string, unknown>) => {
      mockHistoryState = state;
    });
    backSpy = vi.fn(() => {
      mockHistoryState = null;
      for (const fn of [...popListeners]) fn();
    });

    vi.stubGlobal('window', {
      history: {
        get state() {
          return mockHistoryState;
        },
        pushState: pushStateSpy,
        back: backSpy,
      },
      addEventListener: vi.fn((evt: string, fn: () => void) => {
        if (evt === 'popstate') popListeners.push(fn);
      }),
      removeEventListener: vi.fn((evt: string, fn: () => void) => {
        if (evt === 'popstate') popListeners = popListeners.filter(l => l !== fn);
      }),
    });
  });

  afterEach(() => {
    navManager.resetForTests();
    vi.unstubAllGlobals();
  });

  it('pushes only one guard entry for nested layers and unwinds modals LIFO on back gestures', async () => {
    const events: string[] = [];

    const unregBoard = navManager.register(() => events.push('board'));
    expect(pushStateSpy).toHaveBeenCalledTimes(1);

    // Opening nested modals must NOT spam extra history entries
    let unregCard: (() => void) | null = null;
    unregCard = navManager.register(() => {
      events.push('card');
      unregCard?.();
    });
    expect(pushStateSpy).toHaveBeenCalledTimes(1);
    expect(navManager.depth).toBe(2);

    // Simulate Android Back / iOS swipe-back #1 -> closes Hand Card only
    mockHistoryState = null;
    for (const fn of [...popListeners]) fn();
    await Promise.resolve();

    expect(events).toEqual(['card']);
    expect(navManager.depth).toBe(1);
    // Guard re-armed because board is still active
    expect(pushStateSpy).toHaveBeenCalledTimes(2);

    // Simulate Back #2 -> triggers board handler
    mockHistoryState = null;
    for (const fn of [...popListeners]) fn();
    await Promise.resolve();

    expect(events).toEqual(['card', 'board']);
    unregBoard();
  });

  it('cleans up the history guard once when all layers close via in-app buttons', async () => {
    const unreg = navManager.register(() => {});
    expect(pushStateSpy).toHaveBeenCalledTimes(1);

    unreg();
    await new Promise(r => setTimeout(r, 10));
    expect(backSpy).toHaveBeenCalledTimes(1);
    expect(navManager.depth).toBe(0);
  });
});
