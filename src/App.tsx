// ============================================================
// App - screens, game state, multiplayer glue
// ============================================================

import { useState, useCallback, useEffect, useRef } from 'react';
import { GameState, Tile, ActionType, GamePhase } from './engine/types';
import {
  GameConfig,
  createGame,
  dealTiles,
  processAction,
  startNextRound,
  skipCharleston,
  advanceCharlestonWithoutPass,
} from './engine/game';
import { getCharlestonRound } from './engine/charleston';
import {
  applyCharlestonPass,
  resolveCharlestonSelections,
  runSoloCharleston,
} from './game/charleston-flow';
import { MainMenu } from './components/MainMenu';
import { GameBoard } from './components/GameBoard';
import { CharlestonDialog } from './components/CharlestonDialog';
import { LobbyScreen } from './components/LobbyScreen';
import { Tutorial } from './components/Tutorial';
import { SettingsPanel } from './components/SettingsPanel';
import { UpdateBanner } from './components/UpdateBanner';
import { BusyDots } from './components/BusyDots';
import { PeerManager, type ConnectionStatus } from './network/peer-manager';
import { serializeAction, type LobbyState } from './network/protocol';
import { AppPrefs, loadPrefs, prefsToGamePlayers, savePrefs } from './game-settings';
import { useAIGameLoop } from './hooks/useAIGameLoop';
import { useWakeLock } from './hooks/useWakeLock';
import { setHapticsEnabled } from './haptics';
import {
  clearMultiplayerLobbyIntent,
  ensureFreshForMultiplayer,
  markOpenMultiplayerLobby,
  noteMultiplayerReturnFromUrl,
  shouldOpenMultiplayerLobby,
} from './multiplayer-fresh';
import { noteMpDeepLinkFromUrl, saveMpLastTable } from './mp-session';
import { transitionScreen, useBackHandler, useBeforeUnloadGuard } from './navigation';
import './styles/index.css';
import './styles/menu.css';
import './styles/game.css';
import './styles/tiles.css';
import './styles/hand-rack.css';

type Screen = 'menu' | 'connecting' | 'playing' | 'lobby' | 'tutorial';

export default function App() {
  const [screen, setScreen] = useState<Screen>('menu');
  const screenRef = useRef<Screen>('menu');
  screenRef.current = screen;

  const [gameState, setGameState] = useState<GameState | null>(null);
  const [selectedTile, setSelectedTile] = useState<Tile | null>(null);
  const [humanPlayerIndex, setHumanPlayerIndex] = useState(0);
  const [peerManager, setPeerManager] = useState<PeerManager | null>(null);
  const [mpStatus, setMpStatus] = useState<ConnectionStatus>('disconnected');
  const [mpLobby, setMpLobby] = useState<LobbyState | null>(null);
  const [mpError, setMpError] = useState<string | null>(null);
  const [prefs, setPrefs] = useState<AppPrefs>(() => loadPrefs());

  const prefsRef = useRef(prefs);
  useEffect(() => {
    prefsRef.current = prefs;
    setHapticsEnabled(prefs.haptics);
  }, [prefs]);

  const [showSettings, setShowSettings] = useState(false);
  const [charlestonWaiting, setCharlestonWaiting] = useState(false);

  const gameStateRef = useRef(gameState);
  gameStateRef.current = gameState;
  const humanPlayerIndexRef = useRef(humanPlayerIndex);
  humanPlayerIndexRef.current = humanPlayerIndex;
  const peerManagerRef = useRef(peerManager);
  peerManagerRef.current = peerManager;
  const charlestonSelectionsRef = useRef(new Map<number, number[]>());
  const charlestonMemoryRef = useRef<{
    phase: GamePhase;
    passed: Tile[];
    handBefore: number[];
  } | null>(null);
  const disconnectGraceRef = useRef(new Map<number, ReturnType<typeof setTimeout>>());

  const navigateScreen = useCallback((next: Screen, options?: { animate?: boolean }) => {
    if (screenRef.current === next) return;
    transitionScreen(() => setScreen(next), options);
  }, []);

  // Family tables: give people time to unlock a phone / switch Wi‑Fi before AI takes over
  const DISCONNECT_GRACE_MS = 60000;

  const clearDisconnectGrace = useCallback((playerIndex?: number) => {
    if (playerIndex !== undefined) {
      const t = disconnectGraceRef.current.get(playerIndex);
      if (t) clearTimeout(t);
      disconnectGraceRef.current.delete(playerIndex);
      return;
    }
    for (const t of disconnectGraceRef.current.values()) clearTimeout(t);
    disconnectGraceRef.current.clear();
  }, []);

  const { clearTimers } = useAIGameLoop(
    gameState,
    humanPlayerIndex,
    peerManager,
    prefs.speed,
    setGameState,
  );

  useEffect(() => {
    document.documentElement.className = `app-screen-${screen}`;
    return () => {
      document.documentElement.className = '';
    };
  }, [screen]);

  useEffect(
    () => () => {
      peerManagerRef.current?.disconnect();
      clearDisconnectGrace();
    },
    [clearDisconnectGrace],
  );

  /**
   * Returns true if Charleston resolved and advanced phase, false if still waiting on humans.
   */
  const finishHostCharleston = useCallback(
    (state: GameState, selections: Map<number, number[]>): boolean => {
      const pm = peerManagerRef.current;
      if (!pm?.isHost) return false;
      if (!state.phase.startsWith('charleston')) return false;
      const resolved = resolveCharlestonSelections(state, selections);
      if (!resolved) return false;
      selections.clear();
      const next = applyCharlestonPass(state, resolved);
      setGameState(next);
      setCharlestonWaiting(false);
      pm.syncGameState(next);
      return true;
    },
    [],
  );

  const seatToAIAndContinue = useCallback(
    (playerIndex: number, reason: string) => {
      clearDisconnectGrace(playerIndex);
      setGameState(current => {
        if (!current) return null;
        const seat = current.players[playerIndex];
        if (!seat || seat.type === 'ai') return current;
        const updated: GameState = {
          ...current,
          players: current.players.map((p, i) =>
            i === playerIndex
              ? { ...p, type: 'ai' as const, difficulty: p.difficulty ?? 'medium' }
              : p,
          ),
          log: [
            ...current.log,
            {
              timestamp: Date.now(),
              playerId: 'system',
              action: 'pass' as const,
              message: reason,
            },
          ],
        };
        // If everyone else already passed in Charleston, don't leave the table stuck waiting!
        if (updated.phase.startsWith('charleston')) {
          const resolved = resolveCharlestonSelections(updated, charlestonSelectionsRef.current);
          if (resolved) {
            charlestonSelectionsRef.current.clear();
            const advanced = applyCharlestonPass(updated, resolved);
            setCharlestonWaiting(false);
            peerManagerRef.current?.syncGameState(advanced);
            return advanced;
          }
        }
        peerManagerRef.current?.syncGameState(updated);
        return updated;
      });
    },
    [clearDisconnectGrace],
  );

  const enterPlaying = useCallback(
    (state: GameState, seat: number, options?: { freshRound?: boolean }) => {
      if (options?.freshRound) {
        charlestonSelectionsRef.current.clear();
        charlestonMemoryRef.current = null;
        setCharlestonWaiting(false);
      }
      setGameState(state);
      setHumanPlayerIndex(seat);
      setSelectedTile(null);
      navigateScreen('playing');
    },
    [navigateScreen],
  );

  const handlePlayMultiplayer = useCallback(() => {
    peerManagerRef.current?.disconnect();
    setMpStatus('disconnected');
    setMpLobby(null);
    setMpError(null);

    const pm = new PeerManager({
      onStatusChange: status => {
        setMpStatus(status);
        if (status === 'connected') setMpError(null);
      },
      onLobbyUpdate: lobby => {
        setMpLobby({
          ...lobby,
          slots: lobby.slots.map(s => ({ ...s })),
        });
      },
      onGameStart: (state, playerIndex) => {
        enterPlaying(state, playerIndex, {
          freshRound: state.phase === 'charleston_first_right',
        });
      },
      onGameStateSync: next => {
        setGameState(next);
      },
      onPlayerRenamed: (playerIndex, playerName) => {
        setGameState(current => {
          if (!current) return current;
          if (current.players[playerIndex]?.name === playerName) return current;
          const next = {
            ...current,
            players: current.players.map((p, i) =>
              i === playerIndex ? { ...p, name: playerName } : p,
            ),
          };
          peerManagerRef.current?.syncGameState(next);
          return next;
        });
      },
      onPlayerDisconnected: playerIndex => {
        clearDisconnectGrace(playerIndex);
        const timer = setTimeout(() => {
          disconnectGraceRef.current.delete(playerIndex);
          const seatName = gameStateRef.current?.players[playerIndex]?.name ?? 'Player';
          seatToAIAndContinue(
            playerIndex,
            `${seatName} disconnected - AI is playing their seat until they rejoin.`,
          );
        }, DISCONNECT_GRACE_MS);
        disconnectGraceRef.current.set(playerIndex, timer);
        setGameState(current => {
          if (!current) return null;
          const seat = current.players[playerIndex];
          if (!seat) return current;
          return {
            ...current,
            log: [
              ...current.log,
              {
                timestamp: Date.now(),
                playerId: 'system',
                action: 'pass' as const,
                message: `${seat.name} lost connection - waiting briefly before AI takes over…`,
              },
            ],
          };
        });
      },
      onPlayerRejoined: playerIndex => {
        clearDisconnectGrace(playerIndex);
        setGameState(current => {
          if (!current) return null;
          const next = {
            ...current,
            players: current.players.map((p, i) =>
              i === playerIndex ? { ...p, type: 'human' as const } : p,
            ),
            log: [
              ...current.log,
              {
                timestamp: Date.now(),
                playerId: 'system',
                action: 'pass' as const,
                message: `${current.players[playerIndex]?.name ?? 'Player'} rejoined.`,
              },
            ],
          };
          peerManagerRef.current?.syncGameState(next);
          return next;
        });
      },
      onGameAction: (msg, playerIndex) => {
        if (!peerManagerRef.current?.isHost) return;
        const serializableAction = msg.payload.action;
        setGameState(current => {
          if (!current) return null;
          const seatPlayer = current.players[playerIndex];
          if (!seatPlayer || seatPlayer.type !== 'human') return current;
          const targetTile =
            serializableAction.targetTileId !== undefined &&
            current.lastDiscard?.id === serializableAction.targetTileId
              ? current.lastDiscard
              : undefined;
          // Authenticated seat - ignore client-supplied playerId
          const newState = processAction(current, {
            type: serializableAction.type,
            playerId: seatPlayer.id,
            tiles: serializableAction.tiles,
            targetTile,
          });
          peerManagerRef.current?.syncGameState(newState);
          return newState;
        });
      },
      onCharlestonTiles: (playerIdx, tileIds) => {
        if (!peerManagerRef.current?.isHost) return;
        const current = gameStateRef.current;
        if (!current) return;
        const round = getCharlestonRound(current.phase);
        const unique = new Set(tileIds);
        if (unique.size !== tileIds.length) return;
        if (round === 'courtesy') {
          if (tileIds.length > 3) return;
        } else if (tileIds.length !== 3) {
          return;
        }
        charlestonSelectionsRef.current.set(playerIdx, tileIds);
        finishHostCharleston(current, charlestonSelectionsRef.current);
      },
      onCharlestonControl: (kind, _playerIndex) => {
        if (!peerManagerRef.current?.isHost) return;
        const current = gameStateRef.current;
        if (!current || !current.phase.startsWith('charleston')) return;
        const round = getCharlestonRound(current.phase);
        if (round === 'first') return;
        if (kind === 'skip_rest' && round !== 'second' && round !== 'courtesy') return;
        const next =
          kind === 'skip_rest'
            ? skipCharleston(current)
            : advanceCharlestonWithoutPass(current);
        charlestonSelectionsRef.current.clear();
        charlestonMemoryRef.current = null;
        setGameState(next);
        setCharlestonWaiting(false);
        peerManagerRef.current.syncGameState(next);
      },
      onChat: () => {},
      onError: err => {
        setMpError(err);
      },
    });

    setPeerManager(pm);
    navigateScreen('lobby');
  }, [enterPlaying, finishHostCharleston, clearDisconnectGrace, seatToAIAndContinue, navigateScreen]);

  // After a multiplayer-bound cache reload (?mp=1), or a ?room= invite link, open the lobby
  useEffect(() => {
    noteMultiplayerReturnFromUrl();
    if (noteMpDeepLinkFromUrl()) markOpenMultiplayerLobby();
  }, []);

  useEffect(() => {
    if (screen !== 'menu') return;
    if (!shouldOpenMultiplayerLobby()) return;
    clearMultiplayerLobbyIntent();
    handlePlayMultiplayer();
  }, [screen, handlePlayMultiplayer]);

  const openMultiplayer = useCallback(async () => {
    navigateScreen('connecting');
    const result = await ensureFreshForMultiplayer();
    if (result === 'reloading') return;
    // Only continue if user didn't cancel out of 'connecting'
    if (screenRef.current !== 'connecting') return;
    handlePlayMultiplayer();
  }, [handlePlayMultiplayer, navigateScreen]);

  const handleStartGame = useCallback(
    (config: GameConfig) => {
      const dealt = dealTiles(
        createGame({ scoringRules: prefsRef.current.houseRules, ...config }),
      );
      const pm = peerManagerRef.current;
      if (pm?.roomCode && pm.resumeKey) {
        const seatName =
          config.players[pm.playerIndex]?.name ||
          config.players[0]?.name ||
          'Player';
        saveMpLastTable({
          roomCode: pm.roomCode,
          seatKey: pm.resumeKey,
          playerName: seatName,
        });
      }
      if (pm?.isHost) {
        enterPlaying(dealt, 0, { freshRound: true });
        pm.startGame(dealt);
        return;
      }
      enterPlaying(dealt, 0, { freshRound: true });
    },
    [enterPlaying],
  );

  const handleAction = useCallback(
    (actionType: ActionType, tiles?: Tile[]) => {
      const state = gameStateRef.current;
      if (!state) return;

      if (state.phase === 'round_end' && actionType === 'draw') {
        if (!peerManager || peerManager.isHost) {
          const next = startNextRound(state);
          enterPlaying(next, humanPlayerIndexRef.current, { freshRound: true });
          if (peerManager?.isHost) peerManager.startGame(next);
        }
        return;
      }

      const player = state.players[humanPlayerIndexRef.current]!;
      const action = {
        type: actionType,
        playerId: player.id,
        tiles,
        targetTile: state.lastDiscard || undefined,
      };

      if (peerManager && !peerManager.isHost) {
        const sent = peerManager.sendAction({
          type: 'game_action',
          payload: { action: serializeAction(action) },
        });
        if (!sent) {
          setMpError('Connection interrupted — reconnecting to the host…');
        }
        return;
      }

      const newState = processAction(state, action);
      setGameState(newState);
      if (peerManager?.isHost) peerManager.syncGameState(newState);
    },
    [peerManager, enterPlaying],
  );

  const handleCharlestonConfirm = useCallback(
    (tiles: Tile[]) => {
      const state = gameStateRef.current;
      if (!state) return;
      const humanIdx = humanPlayerIndexRef.current;

      charlestonMemoryRef.current = {
        phase: state.phase,
        passed: tiles,
        handBefore: state.players[humanIdx]!.hand.map(t => t.id),
      };

      if (peerManager) {
        if (peerManager.isHost) {
          charlestonSelectionsRef.current.set(humanIdx, tiles.map(t => t.id));
          const resolved = finishHostCharleston(state, charlestonSelectionsRef.current);
          if (!resolved) setCharlestonWaiting(true);
        } else {
          const sent = peerManager.sendCharlestonTiles(
            humanIdx,
            tiles.map(t => t.id),
          );
          if (sent) {
            setCharlestonWaiting(true);
          } else {
            setMpError('Connection interrupted — reconnecting before passing tiles…');
          }
        }
        return;
      }

      setGameState(runSoloCharleston(state, humanIdx, tiles));
    },
    [peerManager, finishHostCharleston],
  );

  const handleSkipPass = useCallback(() => {
    const state = gameStateRef.current;
    if (!state) return;
    if (getCharlestonRound(state.phase) === 'first') return;
    if (peerManager && !peerManager.isHost) {
      const sent = peerManager.sendCharlestonControl('skip_pass');
      if (sent) setCharlestonWaiting(true);
      else setMpError('Connection interrupted — reconnecting to the host…');
      return;
    }
    const next = advanceCharlestonWithoutPass(state);
    charlestonSelectionsRef.current.clear();
    charlestonMemoryRef.current = null;
    setGameState(next);
    setCharlestonWaiting(false);
    if (peerManager?.isHost) peerManager.syncGameState(next);
  }, [peerManager]);

  const handleSkipRest = useCallback(() => {
    const state = gameStateRef.current;
    if (!state) return;
    const round = getCharlestonRound(state.phase);
    if (round !== 'second' && round !== 'courtesy') return;
    if (peerManager && !peerManager.isHost) {
      const sent = peerManager.sendCharlestonControl('skip_rest');
      if (sent) setCharlestonWaiting(true);
      else setMpError('Connection interrupted — reconnecting to the host…');
      return;
    }
    const next = skipCharleston(state);
    charlestonSelectionsRef.current.clear();
    charlestonMemoryRef.current = null;
    setGameState(next);
    setCharlestonWaiting(false);
    if (peerManager?.isHost) peerManager.syncGameState(next);
  }, [peerManager]);

  useEffect(() => {
    setCharlestonWaiting(false);
  }, [gameState?.phase]);

  const handlePrefsChange = useCallback((next: AppPrefs) => {
    setPrefs(next);
    savePrefs(next);
  }, []);

  const handleQuitToMenu = useCallback(() => {
    clearTimers();
    clearDisconnectGrace();
    clearMultiplayerLobbyIntent();
    charlestonSelectionsRef.current.clear();
    charlestonMemoryRef.current = null;
    setCharlestonWaiting(false);
    peerManagerRef.current?.disconnect();
    setPeerManager(null);
    setMpStatus('disconnected');
    setMpLobby(null);
    setMpError(null);
    setGameState(null);
    setSelectedTile(null);
    navigateScreen('menu');
  }, [clearTimers, clearDisconnectGrace, navigateScreen]);

  const handleReconnectMp = useCallback(() => {
    setMpError(null);
    void peerManagerRef.current?.reconnect();
  }, []);

  const handleFillOfflineSeatInGame = useCallback(
    (playerIndex: number) => {
      const pm = peerManagerRef.current;
      if (!pm?.isHost) return;
      pm.fillSeatWithAI(playerIndex);
      const seatName = gameStateRef.current?.players[playerIndex]?.name ?? 'Player';
      seatToAIAndContinue(playerIndex, `Host sat AI in for ${seatName}.`);
    },
    [seatToAIAndContinue],
  );

  const handleNewGameFromSettings = useCallback(() => {
    if (peerManagerRef.current && !peerManagerRef.current.isHost) return;
    const current = gameStateRef.current;
    handleStartGame({
      players: current
        ? current.players.map(p => ({
            name: p.name,
            type: p.type,
            difficulty: p.difficulty,
          }))
        : prefsToGamePlayers(prefs),
    });
  }, [prefs, handleStartGame]);

  const applyLiveNames = useCallback((names: string[]) => {
    setGameState(prev => {
      if (!prev) return prev;
      const next = {
        ...prev,
        players: prev.players.map((p, i) => ({
          ...p,
          name: names[i] ?? p.name,
        })),
      };
      if (peerManagerRef.current?.isHost) {
        peerManagerRef.current.syncGameState(next);
      }
      return next;
    });
  }, []);

  // Android Back / iOS swipe-back from the transient connecting screen returns to Menu
  useBackHandler(screen === 'connecting', () => {
    clearMultiplayerLobbyIntent();
    navigateScreen('menu', { animate: false });
  });

  const showCharleston =
    !!gameState &&
    gameState.phase.startsWith('charleston') &&
    gameState.phase !== 'playing';

  const inGame = screen === 'playing' && !!gameState;

  // Guard accidental tab close/refresh during live games or active multiplayer rooms
  useBeforeUnloadGuard(inGame || (screen === 'lobby' && !!mpLobby));

  const charlestonRecap = (() => {
    const memory = charlestonMemoryRef.current;
    if (!gameState || !memory) return null;
    if (memory.phase === gameState.phase) return null;
    const before = new Set(memory.handBefore);
    const received = gameState.players[humanPlayerIndex]!.hand.filter(
      t => !before.has(t.id),
    );
    if (received.length === 0) return null;
    return { passed: memory.passed, received };
  })();

  useWakeLock(inGame || screen === 'lobby');

  const offlineHumans =
    peerManager?.isHost && mpLobby && gameState
      ? mpLobby.slots.filter(
          s =>
            s.index !== 0 &&
            s.type === 'human' &&
            !s.connected &&
            gameState.players[s.index]?.type === 'human',
        )
      : [];

  return (
    <>
      <UpdateBanner inGame={inGame} />
      {screen === 'menu' && (
        <MainMenu
          onStartGame={handleStartGame}
          onPlayMultiplayer={openMultiplayer}
          onStartTutorial={() => navigateScreen('tutorial')}
          onOpenSettings={() => setShowSettings(true)}
          prefs={prefs}
          onPrefsChange={handlePrefsChange}
        />
      )}
      {screen === 'connecting' && (
        <div className="connecting-screen" role="status" aria-live="polite">
          <div className="connecting-card">
            <button
              type="button"
              className="menu-logo-home"
              onClick={() => {
                clearMultiplayerLobbyIntent();
                navigateScreen('menu');
              }}
              aria-label="Back to home"
            >
              Mahjon
            </button>
            <p className="connecting-title">
              Connecting
              <BusyDots />
            </p>
            <p className="connecting-hint">
              Getting the latest version so everyone plays the same build
            </p>
            <button
              type="button"
              className="btn btn-secondary"
              style={{ marginTop: 20, width: '100%' }}
              onClick={() => {
                clearMultiplayerLobbyIntent();
                navigateScreen('menu');
              }}
            >
              Cancel
            </button>
          </div>
        </div>
      )}
      {screen === 'lobby' && peerManager && (
        <LobbyScreen
          peerManager={peerManager}
          status={mpStatus}
          lobby={mpLobby}
          networkError={mpError}
          onClearNetworkError={() => setMpError(null)}
          onReconnect={handleReconnectMp}
          onStartGame={handleStartGame}
          defaultName={prefs.humanName}
          onOpenSettings={() => setShowSettings(true)}
          onBack={() => {
            clearMultiplayerLobbyIntent();
            peerManager.disconnect();
            setPeerManager(null);
            setMpStatus('disconnected');
            setMpLobby(null);
            setMpError(null);
            navigateScreen('menu');
          }}
          onNamePersist={name => {
            if (prefsRef.current.humanName !== name) {
              handlePrefsChange({ ...prefsRef.current, humanName: name });
            }
          }}
        />
      )}
      {screen === 'tutorial' && (
        <Tutorial
          onBack={() => navigateScreen('menu')}
          onStartPlaying={() => {
            handleStartGame({ players: prefsToGamePlayers(prefs) });
          }}
        />
      )}
      {screen === 'playing' && gameState && (
        <>
          <GameBoard
            state={gameState}
            humanPlayerIndex={humanPlayerIndex}
            onAction={handleAction}
            selectedTile={selectedTile}
            onSelectTile={setSelectedTile}
            onOpenSettings={() => setShowSettings(true)}
            onQuitToMenu={handleQuitToMenu}
            teachMode={prefs.teachMode}
            roomCode={peerManager?.roomCode || undefined}
            resumeKey={peerManager?.resumeKey || undefined}
            isHost={!!peerManager?.isHost}
            canStartNextRound={!peerManager || peerManager.isHost}
            mpStatus={peerManager ? mpStatus : undefined}
            mpError={peerManager ? mpError : null}
            offlineHumans={offlineHumans}
            onReconnectMp={peerManager ? handleReconnectMp : undefined}
            onFillSeatWithAI={peerManager?.isHost ? handleFillOfflineSeatInGame : undefined}
            charlestonOpen={showCharleston}
          />
          {showCharleston && (
            <CharlestonDialog
              phase={gameState.phase}
              hand={gameState.players[humanPlayerIndex]!.hand}
              onConfirm={handleCharlestonConfirm}
              teachMode={prefs.teachMode}
              waitingForOthers={charlestonWaiting}
              lastPassed={charlestonRecap?.passed}
              lastReceived={charlestonRecap?.received}
              onOpenSettings={() => setShowSettings(true)}
              onQuitToMenu={handleQuitToMenu}
              roomCode={peerManager?.roomCode || undefined}
              mpStatus={peerManager ? mpStatus : undefined}
              mpError={peerManager ? mpError : null}
              onReconnectMp={peerManager ? handleReconnectMp : undefined}
              onSkip={
                getCharlestonRound(gameState.phase) !== 'first'
                  ? handleSkipPass
                  : undefined
              }
              onSkipRest={
                getCharlestonRound(gameState.phase) === 'second' ||
                getCharlestonRound(gameState.phase) === 'courtesy'
                  ? handleSkipRest
                  : undefined
              }
            />
          )}
        </>
      )}

      {showSettings && (
        <SettingsPanel
          prefs={prefs}
          onPrefsChange={handlePrefsChange}
          onClose={() => setShowSettings(false)}
          inGame={inGame}
          players={gameState?.players}
          roomCode={peerManager?.roomCode || undefined}
          resumeKey={peerManager?.resumeKey || undefined}
          onApplyLiveNames={
            !peerManager || peerManager.isHost ? applyLiveNames : undefined
          }
          onRenameSelf={
            peerManager
              ? (name: string) => {
                  peerManager.renameSelf(name);
                }
              : undefined
          }
          onNewGame={
            !peerManager || peerManager.isHost ? handleNewGameFromSettings : undefined
          }
          onQuitToMenu={handleQuitToMenu}
        />
      )}
    </>
  );
}
