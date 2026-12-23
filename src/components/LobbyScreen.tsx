// ============================================================
// LobbyScreen - family-friendly multiplayer lobby
// ============================================================

import { useState, useEffect, useCallback, useRef, type FormEvent } from 'react';
import {
  PeerManager,
  ConnectionCancelledError,
  type ConnectionStatus,
} from '../network/peer-manager';
import { LobbyState, LobbySlot } from '../network/protocol';
import { GameConfig } from '../engine/game';
import {
  loadMpLastTable,
  peekMpDeepLink,
  readMpDeepLink,
  saveMpLastTable,
  shareOrCopyInvite,
  type MpLastTable,
} from '../mp-session';
import { persistHumanName } from '../game-settings';
import { useBackHandler } from '../navigation';
import { ConfirmDialog } from './ConfirmDialog';
import { BusyDots } from './BusyDots';

interface LobbyScreenProps {
  peerManager: PeerManager;
  status: ConnectionStatus;
  lobby: LobbyState | null;
  networkError: string | null;
  onClearNetworkError: () => void;
  onReconnect: () => void;
  onStartGame: (config: GameConfig) => void;
  onBack: () => void;
  onOpenSettings: () => void;
  defaultName?: string;
  onNamePersist?: (name: string) => void;
}

const SEATS = ['East', 'South', 'West', 'North'] as const;

export function LobbyScreen({
  peerManager,
  status,
  lobby,
  networkError,
  onClearNetworkError,
  onReconnect,
  onStartGame,
  onBack,
  onOpenSettings,
  defaultName = 'Player',
  onNamePersist,
}: LobbyScreenProps) {
  const [deep] = useState(() => {
    const peeked = peekMpDeepLink();
    if (peeked.room || peeked.seat) return readMpDeepLink();
    return {};
  });
  const [lastTable] = useState<MpLastTable | null>(() => loadMpLastTable());

  const [mode, setMode] = useState<'choose' | 'host' | 'join'>('choose');
  const [playerName, setPlayerName] = useState(
    lastTable?.playerName || defaultName,
  );
  const [roomCode, setRoomCode] = useState(deep.room || '');
  const [resumeKey, setResumeKey] = useState(deep.seat || '');
  const [showAdvancedJoin, setShowAdvancedJoin] = useState(!!deep.seat);
  const [localError, setLocalError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'host' | 'join' | 'resume' | null>(null);
  const [copied, setCopied] = useState<'room' | 'seat' | 'invite' | null>(null);
  const [confirmLeave, setConfirmLeave] = useState(false);

  const actionGen = useRef(0);
  const lastSentNameRef = useRef<string | null>(null);

  const error = localError || networkError;

  const clearErrors = useCallback(() => {
    setLocalError(null);
    onClearNetworkError();
  }, [onClearNetworkError]);

  // Persist seat credentials once we have them in a lobby
  const activeSeatKey =
    lobby?.slots[peerManager.playerIndex]?.resumeKey || peerManager.resumeKey || '';
  const activeRoomCode = lobby?.roomCode || peerManager.roomCode || '';

  useEffect(() => {
    if (!activeSeatKey || !activeRoomCode) return;
    saveMpLastTable({
      roomCode: activeRoomCode,
      seatKey: activeSeatKey,
      playerName: playerName.trim() || 'Player',
    });
  }, [activeSeatKey, activeRoomCode, playerName]);

  // Keep table name in sync ONLY when the user edits playerName while in a room.
  // Intentionally does NOT depend on `lobby` so lobby_update never causes a rename loop!
  const inRoom = (mode === 'host' || mode === 'join') && !!lobby;
  useEffect(() => {
    if (!inRoom) {
      lastSentNameRef.current = null;
      return;
    }
    const clean = playerName.trim() || 'Player';
    if (lastSentNameRef.current === null) {
      lastSentNameRef.current = clean;
      return;
    }
    if (clean === lastSentNameRef.current) return;
    const handle = window.setTimeout(() => {
      lastSentNameRef.current = clean;
      persistHumanName(clean);
      onNamePersist?.(clean);
      peerManager.renameSelf(clean);
    }, 450);
    return () => window.clearTimeout(handle);
  }, [inRoom, playerName, peerManager, onNamePersist]);

  const flashCopied = (kind: 'room' | 'seat' | 'invite') => {
    setCopied(kind);
    window.setTimeout(() => setCopied(null), 2200);
  };

  const rememberName = useCallback(
    (raw: string) => {
      const name = raw.trim() || 'Player';
      persistHumanName(name);
      onNamePersist?.(name);
      return name;
    },
    [onNamePersist],
  );

  const leaveToMenu = useCallback(() => {
    actionGen.current += 1;
    setBusy(null);
    setConfirmLeave(false);
    onBack();
  }, [onBack]);

  const handleRequestBack = useCallback(() => {
    if (inRoom) {
      setConfirmLeave(true);
      return;
    }
    leaveToMenu();
  }, [inRoom, leaveToMenu]);

  // Android Back / iOS swipe-back
  useBackHandler(!confirmLeave, handleRequestBack);

  const handleCreateRoom = useCallback(async () => {
    clearErrors();
    setBusy('host');
    const gen = ++actionGen.current;
    try {
      const name = rememberName(playerName);
      setPlayerName(name);
      lastSentNameRef.current = name;
      await peerManager.createRoom(name);
      if (gen !== actionGen.current) return;
      setMode('host');
    } catch (err) {
      if (gen !== actionGen.current || err instanceof ConnectionCancelledError) return;
      setLocalError(
        err instanceof Error ? err.message : 'Could not open a table. Try again.',
      );
    } finally {
      if (gen === actionGen.current) setBusy(null);
    }
  }, [peerManager, playerName, rememberName, clearErrors]);

  const handleJoinRoom = useCallback(
    async (e?: FormEvent) => {
      e?.preventDefault();
      const code = roomCode.trim().toUpperCase();
      if (code.length < 3) {
        setLocalError('Enter the room code from the person hosting.');
        return;
      }
      clearErrors();
      setBusy('join');
      const gen = ++actionGen.current;
      try {
        const name = rememberName(playerName);
        setPlayerName(name);
        lastSentNameRef.current = name;
        await peerManager.joinRoom(code, name, resumeKey.trim() || undefined);
        if (gen !== actionGen.current) return;
        setMode('join');
      } catch (err) {
        if (gen !== actionGen.current || err instanceof ConnectionCancelledError) return;
        setMode('choose');
        setLocalError(
          err instanceof Error ? err.message : 'Could not join - check the code and try again.',
        );
      } finally {
        if (gen === actionGen.current) setBusy(null);
      }
    },
    [peerManager, roomCode, playerName, resumeKey, rememberName, clearErrors],
  );

  const handleResumeLast = useCallback(async () => {
    if (!lastTable) return;
    setPlayerName(lastTable.playerName);
    setRoomCode(lastTable.roomCode);
    setResumeKey(lastTable.seatKey);
    setShowAdvancedJoin(true);
    clearErrors();
    setBusy('resume');
    const gen = ++actionGen.current;
    try {
      lastSentNameRef.current = lastTable.playerName;
      await peerManager.joinRoom(
        lastTable.roomCode,
        lastTable.playerName,
        lastTable.seatKey,
      );
      if (gen !== actionGen.current) return;
      setMode('join');
    } catch (err) {
      if (gen !== actionGen.current || err instanceof ConnectionCancelledError) return;
      setMode('choose');
      setLocalError(
        err instanceof Error
          ? err.message
          : 'Could not resume. Ask the host for the room code, or create a new table.',
      );
    } finally {
      if (gen === actionGen.current) setBusy(null);
    }
  }, [lastTable, peerManager, clearErrors]);

  const handleStartGame = useCallback(() => {
    if (!lobby) return;
    const offlineHuman = lobby.slots.find(s => s.type === 'human' && !s.connected);
    if (offlineHuman) {
      setLocalError(
        `${offlineHuman.playerName} isn’t connected. Wait for them, or tap “Sit AI here” on their seat.`,
      );
      return;
    }
    const people = lobby.slots.filter(s => s.type === 'human' && s.connected).length;
    if (people < 2) {
      setLocalError(
        'Need at least 2 people for a group game. Wait for someone to join, or go back and use Quick Start vs AI.',
      );
      return;
    }
    if (people > 4) {
      setLocalError('Mahjong is 4 seats max.');
      return;
    }
    clearErrors();
    onStartGame({
      players: lobby.slots.map(s => ({
        name: s.playerName,
        type: s.type,
        difficulty: s.type === 'ai' ? s.difficulty || 'medium' : undefined,
      })),
    });
  }, [lobby, onStartGame, clearErrors]);

  const handleSlotChange = useCallback(
    (index: number, updates: Partial<LobbySlot>) => {
      if (peerManager.isHost) peerManager.updateSlot(index, updates);
    },
    [peerManager],
  );

  const humanCount = lobby
    ? lobby.slots.filter(s => s.type === 'human' && s.connected).length
    : 0;

  const copyRoomCode = async () => {
    if (!activeRoomCode) return;
    try {
      await navigator.clipboard.writeText(activeRoomCode);
      flashCopied('room');
    } catch {
      /* ignore */
    }
  };

  const copySeatKey = async () => {
    if (!activeSeatKey) return;
    try {
      await navigator.clipboard.writeText(activeSeatKey);
      flashCopied('seat');
    } catch {
      /* ignore */
    }
  };

  const shareInvite = async () => {
    if (!activeRoomCode) return;
    const result = await shareOrCopyInvite(activeRoomCode, playerName);
    if (result === 'copied') flashCopied('invite');
  };

  const isInviteFlow = mode === 'choose' && !!deep.room;
  const isDisconnectedInRoom = inRoom && (status === 'disconnected' || status === 'error');
  const isReconnectingInRoom = inRoom && status === 'reconnecting';

  return (
    <div className="main-menu main-menu--sub">
      <div className="nav-top-bar">
        <button
          type="button"
          className="nav-back-btn"
          onClick={handleRequestBack}
          id="mp-top-back-btn"
        >
          {inRoom ? '← Leave' : '← Home'}
        </button>
        <span className="nav-top-title">
          {inRoom ? `Room ${activeRoomCode}` : 'Play with Group'}
        </span>
        <button
          type="button"
          className="nav-top-action"
          onClick={onOpenSettings}
          aria-label="Settings"
        >
          ⚙
        </button>
      </div>

      <div className="menu-card lobby-card">
        {error && (
          <div className="lobby-error" role="alert">
            {error}
          </div>
        )}

        {mode === 'choose' && isInviteFlow && (
          <>
            <form className="lobby-invite-hero" onSubmit={handleJoinRoom}>
              <p className="lobby-invite-hero-sub">You were invited to join room</p>
              <div className="lobby-invite-hero-code">{roomCode}</div>

              <label className="lobby-field" style={{ marginBottom: 0 }}>
                <span>Your name</span>
                <input
                  type="text"
                  value={playerName}
                  onChange={e => setPlayerName(e.target.value)}
                  onBlur={() => setPlayerName(rememberName(playerName))}
                  placeholder="e.g. Alex"
                  id="mp-player-name"
                  autoComplete="nickname"
                  enterKeyHint="go"
                  maxLength={20}
                />
              </label>

              <button
                type="submit"
                className="btn btn-primary"
                disabled={busy !== null || roomCode.trim().length < 3}
                id="join-room-btn"
              >
                {busy === 'join' ? (
                  <>
                    Joining {roomCode}
                    <BusyDots />
                  </>
                ) : (
                  `Join room ${roomCode}`
                )}
              </button>

              {showAdvancedJoin && (
                <label className="lobby-field lobby-field--seat">
                  <span>Seat key (rejoining your seat)</span>
                  <input
                    type="text"
                    value={resumeKey}
                    onChange={e =>
                      setResumeKey(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''))
                    }
                    placeholder="SEAT"
                    maxLength={4}
                    id="resume-key-input"
                    className="lobby-seat-input"
                    autoComplete="off"
                    autoCapitalize="characters"
                    autoCorrect="off"
                    spellCheck={false}
                  />
                </label>
              )}
            </form>

            <div className="lobby-divider">or</div>

            <div className="menu-actions lobby-choose-actions">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={handleCreateRoom}
                id="create-room-btn"
                disabled={busy !== null}
              >
                {busy === 'host' ? (
                  <>
                    Opening table
                    <BusyDots />
                  </>
                ) : (
                  'Host a different table instead'
                )}
              </button>
            </div>
          </>
        )}

        {mode === 'choose' && !isInviteFlow && (
          <>
            <h2>Group table</h2>
            <p className="mp-version-note">
              Play with <strong>2–4 people</strong> on phones, tablets, or laptops. Empty seats play
              as AI — no accounts needed.
            </p>

            <label className="lobby-field">
              <span>Your name</span>
              <input
                type="text"
                value={playerName}
                onChange={e => setPlayerName(e.target.value)}
                onBlur={() => setPlayerName(rememberName(playerName))}
                placeholder="e.g. Alex"
                id="mp-player-name"
                autoComplete="nickname"
                enterKeyHint="done"
                maxLength={20}
              />
            </label>

            <div className="menu-actions lobby-choose-actions">
              <button
                type="button"
                className="btn btn-primary"
                onClick={handleCreateRoom}
                id="create-room-btn"
                disabled={busy !== null}
              >
                {busy === 'host' ? (
                  <>
                    Opening table
                    <BusyDots />
                  </>
                ) : (
                  'Host a table'
                )}
              </button>

              {lastTable && (
                <button
                  type="button"
                  className="btn btn-secondary lobby-resume-btn"
                  onClick={handleResumeLast}
                  disabled={busy !== null}
                >
                  {busy === 'resume' ? (
                    <>
                      Rejoining {lastTable.roomCode}
                      <BusyDots />
                    </>
                  ) : (
                    <>
                      Resume my seat
                      <span className="lobby-resume-meta">
                        Room {lastTable.roomCode} · {lastTable.playerName}
                      </span>
                    </>
                  )}
                </button>
              )}

              <form className="lobby-join-block" onSubmit={handleJoinRoom}>
                <p className="lobby-join-label">Have a room code?</p>
                <div className="lobby-join-row">
                  <input
                    type="text"
                    value={roomCode}
                    onChange={e =>
                      setRoomCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''))
                    }
                    placeholder="CODE"
                    maxLength={5}
                    id="room-code-input"
                    className="lobby-code-input"
                    autoComplete="off"
                    autoCapitalize="characters"
                    autoCorrect="off"
                    spellCheck={false}
                    inputMode="text"
                    enterKeyHint="go"
                    aria-label="Room code"
                  />
                  <button
                    type="submit"
                    className="btn btn-secondary"
                    disabled={busy !== null || roomCode.trim().length < 3}
                    id="join-room-btn"
                  >
                    {busy === 'join' ? (
                      <>
                        Joining
                        <BusyDots />
                      </>
                    ) : (
                      'Join'
                    )}
                  </button>
                </div>

                <button
                  type="button"
                  className="lobby-advanced-toggle"
                  onClick={() => setShowAdvancedJoin(v => !v)}
                  aria-expanded={showAdvancedJoin}
                >
                  {showAdvancedJoin ? 'Hide seat key' : 'Rejoining mid-game? Add seat key'}
                </button>
                {showAdvancedJoin && (
                  <label className="lobby-field lobby-field--seat">
                    <span>Seat key (optional if you use the same name)</span>
                    <input
                      type="text"
                      value={resumeKey}
                      onChange={e =>
                        setResumeKey(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''))
                      }
                      placeholder="SEAT"
                      maxLength={4}
                      id="resume-key-input"
                      className="lobby-seat-input"
                      autoComplete="off"
                      autoCapitalize="characters"
                      autoCorrect="off"
                      spellCheck={false}
                      enterKeyHint="go"
                    />
                  </label>
                )}
              </form>

              <ol className="lobby-howto">
                <li>One person taps <strong>Host a table</strong> and shares the code or link.</li>
                <li>Everyone else opens the link (or enters the code) and taps <strong>Join</strong>.</li>
                <li>Host taps <strong>Start game</strong> once at least 2 people are seated.</li>
              </ol>
            </div>
          </>
        )}

        {inRoom && lobby && (
          <>
            {(isDisconnectedInRoom || isReconnectingInRoom) && (
              <div className="lobby-reconnect-banner" role="status">
                <p>
                  {isReconnectingInRoom ? (
                    <>
                      Reconnecting to room {activeRoomCode}
                      <BusyDots />
                    </>
                  ) : (
                    `Connection to room ${activeRoomCode} dropped.`
                  )}
                </p>
                {isDisconnectedInRoom && (
                  <div className="lobby-reconnect-actions">
                    <button
                      type="button"
                      className="btn btn-primary btn-compact"
                      onClick={onReconnect}
                    >
                      Reconnect
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-compact"
                      onClick={() => {
                        peerManager.disconnect();
                        clearErrors();
                        setMode('choose');
                      }}
                    >
                      Change room
                    </button>
                  </div>
                )}
              </div>
            )}

            <div className="lobby-room-header">
              {mode === 'host' ? (
                <>
                  <p className="lobby-host-lead">You’re hosting — share this code</p>
                  <button
                    type="button"
                    className="lobby-room-code"
                    onClick={copyRoomCode}
                    title="Tap to copy"
                  >
                    {lobby.roomCode}
                  </button>
                  <p className="lobby-room-note" aria-live="polite">
                    {copied === 'room'
                      ? 'Copied! Text it to your group.'
                      : copied === 'invite'
                        ? 'Invite copied — paste into a text.'
                        : 'Tap the code to copy, or share an invite link.'}
                  </p>
                  <button
                    type="button"
                    className="btn btn-primary lobby-share-btn"
                    onClick={shareInvite}
                  >
                    Share invite
                  </button>
                </>
              ) : (
                <>
                  <p className="lobby-host-lead">You’re seated in room</p>
                  <div className="lobby-room-code lobby-room-code--static">{lobby.roomCode}</div>
                  <p className="lobby-room-note">
                    Waiting for {lobby.hostName || 'the host'} to start
                    <BusyDots />
                  </p>
                </>
              )}

              {activeSeatKey && (
                <p className="lobby-seat-key">
                  Your seat key:{' '}
                  <button type="button" className="linkish" onClick={copySeatKey}>
                    <strong>{activeSeatKey}</strong>
                    {copied === 'seat' ? ' · Copied' : ''}
                  </button>
                  <span className="lobby-seat-hint"> — saved on this device</span>
                </p>
              )}
            </div>

            <label className="lobby-field">
              <span>Your name</span>
              <input
                type="text"
                value={playerName}
                onChange={e => setPlayerName(e.target.value)}
                onBlur={() => {
                  const name = rememberName(playerName);
                  setPlayerName(name);
                  lastSentNameRef.current = name;
                  peerManager.renameSelf(name);
                }}
                placeholder="e.g. Alex"
                autoComplete="nickname"
                maxLength={20}
                enterKeyHint="done"
              />
            </label>

            <div className="lobby-slots" role="list">
              {lobby.slots.map((slot, i) => {
                const isYou = i === peerManager.playerIndex;
                const offline = slot.type === 'human' && !slot.connected;
                return (
                  <div
                    key={i}
                    className={`setup-player lobby-seat${isYou ? ' lobby-seat--you' : ''}${
                      offline ? ' lobby-seat--offline' : ''
                    }`}
                    role="listitem"
                  >
                    <span className="seat-label">{SEATS[i]}</span>
                    <span className="lobby-slot-name">
                      {slot.playerName}
                      {isYou ? ' (you)' : ''}
                      {offline ? (
                        <>
                          {' '}
                          - reconnecting
                          <BusyDots />
                        </>
                      ) : (
                        ''
                      )}
                    </span>
                    {mode === 'host' && slot.type === 'ai' && (
                      <select
                        value={slot.difficulty || 'medium'}
                        onChange={e =>
                          handleSlotChange(i, {
                            difficulty: e.target.value as LobbySlot['difficulty'],
                          })
                        }
                        className="lobby-ai-select"
                        aria-label={`${SEATS[i]} AI level`}
                      >
                        <option value="easy">Easy AI</option>
                        <option value="medium">Medium AI</option>
                        <option value="hard">Hard AI</option>
                      </select>
                    )}
                    {mode === 'host' && offline && i !== 0 && (
                      <button
                        type="button"
                        className="btn btn-secondary btn-compact"
                        onClick={() => peerManager.fillSeatWithAI(i)}
                      >
                        Sit AI here
                      </button>
                    )}
                    <span
                      className={`lobby-type-badge lobby-type-badge--${
                        offline ? 'offline' : slot.type
                      }`}
                    >
                      {offline ? 'Away' : slot.type === 'human' ? 'Person' : 'AI'}
                    </span>
                  </div>
                );
              })}
            </div>

            <div className="lobby-actions">
              {mode === 'host' && (
                <button
                  type="button"
                  className="btn btn-primary lobby-start-btn"
                  onClick={handleStartGame}
                  id="start-mp-game-btn"
                  disabled={humanCount < 2 || status === 'disconnected'}
                >
                  {humanCount < 2 ? (
                    <>
                      Waiting for a 2nd person
                      <BusyDots />
                    </>
                  ) : (
                    `Start game · ${humanCount} people (AI fills the rest)`
                  )}
                </button>
              )}
              {mode === 'join' && (
                <p className="lobby-waiting" role="status">
                  Waiting for {lobby.hostName || 'host'} to start
                  <BusyDots />
                </p>
              )}
              <button
                type="button"
                className="btn btn-danger"
                onClick={() => setConfirmLeave(true)}
              >
                Leave table
              </button>
            </div>

            <p className="lobby-status">
              <span className={`lobby-status-dot lobby-status-dot--${status}`} aria-hidden="true" />
              {status === 'connected'
                ? `${humanCount} of 4 people · empty seats are AI`
                : status === 'reconnecting'
                  ? (
                    <>
                      Reconnecting
                      <BusyDots />
                    </>
                  )
                  : status === 'connecting'
                    ? (
                      <>
                        Connecting
                        <BusyDots />
                      </>
                    )
                    : `Disconnected`}
            </p>
          </>
        )}
      </div>

      {confirmLeave && (
        <ConfirmDialog
          title={mode === 'host' ? 'Close this table?' : 'Leave this table?'}
          message={
            mode === 'host'
              ? 'Leaving as host will close the room for everyone connected.'
              : 'You will leave the lobby. You can rejoin with the room code while the host is open.'
          }
          confirmLabel={mode === 'host' ? 'Close table' : 'Leave table'}
          cancelLabel="Stay"
          danger
          onConfirm={leaveToMenu}
          onCancel={() => setConfirmLeave(false)}
        />
      )}
    </div>
  );
}
