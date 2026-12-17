import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from './lib/api';
import { useLive } from './lib/useLive';
import { useRuns } from './lib/useRuns';
import { readPermissionMode } from './lib/permissionMode';
import StatusBar from './components/StatusBar';
import Sidebar from './components/Sidebar';
import Gallery from './components/Gallery';
import Timeline from './components/Timeline';
import Lightbox from './components/Lightbox';
import Splash from './components/Splash';
import RunTabs from './components/RunTabs';
import RunView from './components/RunView';
import MapPage from './components/MapPage';
import CrewPage from './components/CrewPage';
import Composer from './components/Composer';
import ContinueComposer from './components/ContinueComposer';
import Toast from './components/Toast';
import Icon from './components/Icon';
import CodeWorkspace, { ModeSwitch } from './components/CodeWorkspace';

/** Minimum time the boot screen stays up, so it reads as intentional. */
const SPLASH_MIN_MS = 900;
/** Must match the `.splash.is-leaving` animation duration in styles.css. */
const SPLASH_EXIT_MS = 420;

/** A mission in any of these states still has agents at work or a decision waiting. */
const MISSION_ACTIVE = ['understanding', 'awaiting_understanding', 'planning', 'awaiting_approval', 'running'];

export default function App() {
  // Two workspaces over the same data: Code (hand a task to a crew and follow it) and Studio
  // (the gallery, conversations, Map, Crew, Docs and Live, as they have always been).
  const [mode, setMode] = useState(() => (localStorage.getItem('tentacode.mode') === 'studio' ? 'studio' : 'code'));
  const chooseMode = useCallback((m) => {
    setMode(m);
    localStorage.setItem('tentacode.mode', m);
  }, []);
  const [view, setView] = useState('gallery');
  const [projects, setProjects] = useState([]);
  const [sessions, setSessions] = useState([]);
  const [sessionTotal, setSessionTotal] = useState(0);
  const [stats, setStats] = useState(null);
  const [loadingSessions, setLoadingSessions] = useState(true);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [answering, setAnswering] = useState(false);
  const [continuing, setContinuing] = useState(false);

  const [selectedProvider, setSelectedProvider] = useState(null);
  // The folder whose chats the sidebar lists (and the gallery shows); it and
  // every folder beneath it. Remembered across reloads.
  const [selectedFolder, setSelectedFolder] = useState(() => localStorage.getItem('tentacode.folder') || null);
  const [folders, setFolders] = useState([]);
  // Missions: several agents on one goal (the Crew tab). Pushed whole by the
  // server on every change, so the newest copy simply replaces the old one.
  const [missions, setMissions] = useState([]);
  // Where the next new conversation starts: set by "new conversation here" in
  // the folder tree; otherwise the folder selected in the sidebar.
  const [newRunCwd, setNewRunCwd] = useState(null);
  // An engine update delivered to the desktop app and waiting to be applied.
  const [update, setUpdate] = useState(null);
  const [updating, setUpdating] = useState(false);
  useEffect(() => {
    let stopped = false;
    const check = () =>
      api
        .health()
        .then((h) => {
          if (!stopped) setUpdate(h.managed && h.update ? h.update : null);
        })
        .catch(() => {});
    check();
    const timer = setInterval(check, 60000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, []);
  const [mapMission, setMapMission] = useState(null);
  // Team runs: a team made from a manifest walking its workflow (pipelines.js).
  const [pipelines, setPipelines] = useState([]);
  const [mapPipeline, setMapPipeline] = useState(null);
  const upsertPipeline = useCallback((pipeline) => {
    if (!pipeline?.id) return;
    setPipelines((prev) => [pipeline, ...prev.filter((x) => x.id !== pipeline.id)].sort((a, b) => b.createdAt - a.createdAt));
  }, []);
  useEffect(() => {
    api.pipelines().then((d) => setPipelines(d.pipelines)).catch(() => {});
  }, []);
  const upsertMission = useCallback((mission) => {
    if (!mission?.id) return;
    setMissions((prev) => {
      const rest = prev.filter((m) => m.id !== mission.id);
      return [mission, ...rest].sort((a, b) => b.createdAt - a.createdAt);
    });
  }, []);
  const dropMission = useCallback((id) => setMissions((prev) => prev.filter((m) => m.id !== id)), []);
  useEffect(() => {
    api.missions().then((d) => setMissions(d.missions)).catch(() => {});
  }, []);
  const [selectedSession, setSelectedSession] = useState(null);
  const [search, setSearch] = useState('');
  const [imagesOnly, setImagesOnly] = useState(false);

  // Bumped whenever live data changes, to make children refetch.
  const [refreshToken, setRefreshToken] = useState(0);

  const [lightbox, setLightbox] = useState(null); // { images, index }

  // Boot screen: shown until the first load settles, then animated away.
  const bootedAt = useRef(Date.now());
  const [firstLoadDone, setFirstLoadDone] = useState(false);
  const [splashLeaving, setSplashLeaving] = useState(false);
  const [splashGone, setSplashGone] = useState(false);

  // ------------------------------------------------------------ live updates

  // Live events arrive in bursts (a scan emits hundreds). Coalesce them into a
  // single refresh shortly after the burst settles.
  const refreshTimer = useRef(null);
  const scheduleRefresh = useCallback(() => {
    if (refreshTimer.current) clearTimeout(refreshTimer.current);
    refreshTimer.current = setTimeout(() => setRefreshToken((n) => n + 1), 700);
  }, []);

  // A scan emits a session/image event for nearly every file it touches -- during
  // the startup scan that is hundreds over a minute or more. Reloading the whole
  // app once per burst re-mounts the sidebar and content and makes the page jump,
  // so while a scan is running the per-item events are ignored and a single
  // refresh is taken when it finishes. Held in a ref so the handler stays stable.
  const scanningRef = useRef(false);

  // The two hooks below are mutually dependent: the runs store needs to know
  // whether the socket is carrying updates (so it can poll when it is not), and
  // the live hook needs a handler that dispatches into the runs store. Routing
  // the handler through a ref breaks the cycle -- `useLive` re-reads it every
  // render, so its identity never matters -- and lets each be declared in the
  // order the other one needs.
  const liveEventHandler = useRef(null);
  const live = useLive({ onEvent: (event) => liveEventHandler.current?.(event) });

  // Agent runs get their own store: they are conversations, not index changes,
  // and they must survive a rescan of the sessions list underneath them.
  const runs = useRuns({ socketConnected: live.mode === 'socket' });
  const {
    handleEvent: handleRunEvent,
    select: selectRun,
    start: startRun,
    continueSession: continueScannedSession,
    resume: resumeRun,
    messagesByRun,
    partialOf,
    startSide,
    send: sendTurn,
    answer: answerPermission,
    stop: stopRun,
    forget: forgetRun,
    dismissCompaction,
    compaction,
    runs: runList,
    activeId: activeRunId,
    active: activeRun,
    messages: runMessages,
    partialMessage,
    activity: runActivity,
    activityOf,
    activityVersion,
    seed: seedRun,
    sending: runSending,
  } = runs;

  const onLiveEvent = useCallback(
    (event) => {
      // Run traffic is a conversation, not an index change: it goes to the runs
      // store and has nothing left to do here. (Its `seq` is the run's own, not a
      // position in the event log -- see the guard in useLive.)
      if (typeof event.type === 'string' && event.type.startsWith('run:')) {
        handleRunEvent(event);
        return;
      }
      if (event.type === 'mission:update') {
        upsertMission(event.mission);
        return;
      }
      if (event.type === 'pipeline:update') {
        upsertPipeline(event.pipeline);
        return;
      }
      if (event.type === 'scan:start') {
        scanningRef.current = true;
      } else if (event.type === 'scan:done') {
        // The one refresh that folds in everything the scan changed.
        scanningRef.current = false;
        scheduleRefresh();
      } else if (
        event.type === 'session:changed' ||
        event.type === 'session:removed' ||
        event.type === 'image:added'
      ) {
        // Outside a scan these are real, isolated changes worth showing at once;
        // during one they are just the scan's own churn, and scan:done covers them.
        if (!scanningRef.current) scheduleRefresh();
      }
    },
    [handleRunEvent, scheduleRefresh, upsertMission, upsertPipeline],
  );

  // Now that both exist, the live hook can dispatch into the runs store.
  liveEventHandler.current = onLiveEvent;

  const { mode: liveMode, scan, lastEventAt } = live;

  useEffect(() => () => clearTimeout(refreshTimer.current), []);

  // ------------------------------------------------------------- data loading

  const loadSessions = useCallback(async () => {
    setLoadingSessions(true);
    try {
      const data = await api.sessions({
        folder: selectedFolder || undefined,
        search: search || undefined,
        withImagesOnly: imagesOnly || undefined,
        provider: selectedProvider || undefined,
      });
      setSessions(data.sessions);
      setSessionTotal(data.total);
      setError(null);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoadingSessions(false);
      setFirstLoadDone(true);
    }
  }, [selectedFolder, search, imagesOnly, selectedProvider]);

  const loadStatsAndProjects = useCallback(async () => {
    try {
      const [s, p, f] = await Promise.all([api.stats(), api.projects(), api.folders()]);
      setFolders(f.folders);
      setStats(s);
      setProjects(p.projects);
    } catch (err) {
      setError(err.message);
    }
  }, []);

  useEffect(() => {
    loadSessions();
  }, [loadSessions, refreshToken]);

  useEffect(() => {
    loadStatsAndProjects();
  }, [loadStatsAndProjects, refreshToken]);

  // Debounce the search box so each keystroke does not hit the API.
  const [searchInput, setSearchInput] = useState('');
  useEffect(() => {
    const t = setTimeout(() => setSearch(searchInput), 250);
    return () => clearTimeout(t);
  }, [searchInput]);

  // ------------------------------------------------------------ boot screen

  // Hold the splash until the first load settles *and* the minimum has elapsed,
  // then play the leave animation before unmounting it.
  useEffect(() => {
    if (!firstLoadDone) return undefined;
    const elapsed = Date.now() - bootedAt.current;
    const wait = Math.max(0, SPLASH_MIN_MS - elapsed);
    const t1 = setTimeout(() => setSplashLeaving(true), wait);
    const t2 = setTimeout(() => setSplashGone(true), wait + SPLASH_EXIT_MS);
    return () => {
      clearTimeout(t1);
      clearTimeout(t2);
    };
  }, [firstLoadDone]);

  // -------------------------------------------------------------- interactions

  const handleRescan = useCallback(async (force) => {
    setBusy(true);
    try {
      await api.scan(force);
      setRefreshToken((n) => n + 1);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }, []);

  const handleSelectProvider = useCallback((provider) => {
    setSelectedProvider(provider);
    setSelectedSession(null);
  }, []);

  const handleSelectFolder = useCallback((folder) => {
    setSelectedFolder(folder);
    if (folder) localStorage.setItem('tentacode.folder', folder);
    else localStorage.removeItem('tentacode.folder');
    setSelectedSession(null);
  }, []);

  const handleSelectSession = useCallback((id) => {
    setSelectedSession(id);
    setView('conversation');
  }, []);

  const openLightbox = useCallback((images, index) => setLightbox({ images, index }), []);

  // ------------------------------------------------------------------- runs

  const handleOpenRun = useCallback(
    (runId) => {
      selectRun(runId);
      setView('live');
    },
    [selectRun],
  );

  const handleNewRun = useCallback(() => {
    selectRun(null);
    setView('live');
  }, [selectRun]);

  const handleStartRun = useCallback(
    async (opts) => {
      // Switch the view first: the run is created before its first turn is sent,
      // so the live pane should already be up to receive the stream.
      setView('live');
      return startRun(opts);
    },
    [startRun],
  );

  const handleAnswer = useCallback(
    async (runId, requestId, behavior, input, message) => {
      setAnswering(true);
      try {
        await answerPermission(runId, requestId, behavior, input, message);
      } catch (err) {
        setError(err.message);
      } finally {
        setAnswering(false);
      }
    },
    [answerPermission],
  );

  // Pause: stop the process but keep the tab, so its work (and cost) halts and it
  // can be resumed later from its transcript.
  const handleStopRun = useCallback(
    async (runId) => {
      try {
        await stopRun(runId);
      } catch (err) {
        setError(err.message);
      }
    },
    [stopRun],
  );

  // Continue: bring a paused run back to life as a fresh process that inherits its
  // whole history, then drop the paused tab so the conversation appears to carry
  // on in place rather than leaving a dead tab behind.
  const handleContinueRun = useCallback(
    async (run) => {
      try {
        const newId = await resumeRun(run.id, { permissionMode: readPermissionMode() });
        if (newId) {
          forgetRun(run.id);
          setView('live');
        }
      } catch (err) {
        setError(err.message);
      }
    },
    [resumeRun, forgetRun],
  );

  // Switch crew: the crew is part of how the agent process starts, so the conversation is stopped
  // and continued at once with the other crew. Its history comes along; the old tab goes away.
  const handleSwitchCrew = useCallback(
    async (run, crew, model) => {
      if (run.status !== 'stopped' && run.status !== 'error') await stopRun(run.id);
      const newId = await resumeRun(run.id, { permissionMode: run.permissionMode, crew: crew === 'none' ? false : crew, model: model || run.modelChoice || run.model || undefined });
      if (newId) {
        forgetRun(run.id);
        // Dropping the old tab clears the open conversation when it was that one: open the new one.
        selectRun(newId);
      }
      return newId;
    },
    [stopRun, resumeRun, forgetRun, selectRun],
  );

  // Send, or for a stopped conversation, restart it first: same history, crew, model and mode.
  const handleSend = useCallback(
    async (runId, text, images) => {
      const run = runList.find((r) => r.id === runId);
      if (run && (run.status === 'stopped' || run.status === 'error')) {
        const newId = await resumeRun(run.id, { permissionMode: run.permissionMode, model: run.modelChoice || run.model || undefined });
        if (!newId) return;
        forgetRun(run.id);
        selectRun(newId);
        await sendTurn(newId, text, images);
        return;
      }
      await sendTurn(runId, text, images);
    },
    [runList, resumeRun, forgetRun, selectRun, sendTurn],
  );

  // Remove: drop the tab. A live run is stopped first, so nothing is left running
  // on the server unseen.
  const handleRemoveRun = useCallback(
    async (run) => {
      try {
        if (run.status !== 'stopped' && run.status !== 'error') {
          await stopRun(run.id);
        }
      } catch (err) {
        setError(err.message);
      }
      forgetRun(run.id);
    },
    [stopRun, forgetRun],
  );

  /** Jump from a live conversation to its transcript on disk. */
  const handleOpenTranscript = useCallback((sessionId) => {
    setSelectedSession(sessionId);
    setView('conversation');
  }, []);

  /**
   * Turn a scanned conversation into a live one.
   *
   * The mode comes from the same remembered preference the compose box uses, read
   * at the moment of the click rather than held in state here, so choosing it in
   * the timeline header and then pressing this takes effect.
   */
  const handleContinueSession = useCallback(
    async (sessionId, { text, images, permissionMode, crew, model } = {}) => {
      if (!sessionId) return;
      setContinuing(true);
      try {
        const runId = await continueScannedSession(sessionId, {
          // The mode is chosen in the chat box or the header; fall back to the
          // remembered preference when a caller (the bare header Fork) omits it.
          permissionMode: permissionMode || readPermissionMode(),
          text,
          images,
          crew,
          model,
        });
        // Only leave the transcript once the run exists: a failure here should
        // leave the reader where they were, with the error in front of them.
        if (runId) setView('live');
      } catch (err) {
        setError(err.message);
      } finally {
        setContinuing(false);
      }
    },
    [continueScannedSession],
  );

  const lightboxImages = useMemo(() => lightbox?.images || [], [lightbox]);

  // The summary for the open transcript, so the conversation chat box can label
  // its branch and know the project it will fork into. May be absent when the
  // session sits outside the current filter -- the chat box copes, and the
  // server has the final say on whether a session can be resumed.
  const activeSession = useMemo(
    () => sessions.find((s) => s.id === selectedSession) || null,
    [sessions, selectedSession],
  );

  // A hint under the splash bar describing what is actually being waited on.
  const splashDetail = useMemo(() => {
    if (scan?.running && scan.filesTotal) {
      return `scanning ${scan.filesDone}/${scan.filesTotal} transcripts…`;
    }
    if (!firstLoadDone) return 'reading transcripts…';
    return 'ready';
  }, [scan, firstLoadDone]);

  return (
    <div className={`app${splashLeaving ? ' is-ready' : ''}`}>
      {!splashGone && <Splash leaving={splashLeaving} detail={splashDetail} />}

      {mode === 'studio' && (
        <StatusBar
          stats={stats}
          mode={liveMode}
          scan={scan}
          onRescan={handleRescan}
          busy={busy}
          lastEventAt={lastEventAt}
        />
      )}

      {error && (
        <div className="notice notice--error notice--bar">
          {error}
          <button className="notice__close" onClick={() => setError(null)} aria-label="Dismiss">
            <Icon name="close" />
          </button>
        </div>
      )}

      {update && (
        <div className="notice notice--bar notice--update">
          <span>
            An update is ready{update.notes ? `: ${update.notes}` : ''}. Applying it restarts the engine, which stops any agent that is working.
          </span>
          <button
            className="btn btn--primary"
            disabled={updating}
            onClick={() => {
              setUpdating(true);
              api.applyUpdate().catch((err) => {
                setUpdating(false);
                setError(err.message);
              });
            }}
          >
            {updating ? 'Restarting…' : 'Apply the update'}
          </button>
        </div>
      )}

      {mode === 'code' && (
        <div className="app__body">
          <CodeWorkspace
            mode={mode}
            onMode={chooseMode}
            sidebar={{
              folders,
              sessions,
              totalSessions: sessionTotal,
              providers: stats?.providers,
              selectedProvider,
              onSelectProvider: handleSelectProvider,
              selectedFolder,
              onSelectFolder: handleSelectFolder,
              onNewInFolder: (folder) => {
                setNewRunCwd(folder);
                selectRun(null);
              },
              selectedSession,
              onSelectSession: handleSelectSession,
              search: searchInput,
              onSearch: setSearchInput,
              imagesOnly,
              onToggleImagesOnly: setImagesOnly,
              loading: loadingSessions,
            }}
            session={activeSession}
            refreshToken={refreshToken}
            onOpenImage={openLightbox}
            onContinueSession={handleContinueSession}
            continuing={continuing}
            pipelines={pipelines}
            onPipelineChange={upsertPipeline}
            missions={missions}
            runs={runList}
            activeRunId={activeRunId}
            activeRun={activeRun}
            onSelectRun={selectRun}
            runMessages={runMessages}
            partialMessage={partialMessage}
            runActivity={runActivity}
            activityOf={activityOf}
            activityVersion={activityVersion}
            runSending={runSending}
            answering={answering}
            onAnswer={handleAnswer}
            onAnswerRaw={answerPermission}
            onSeedRun={seedRun}
            messagesByRun={messagesByRun}
            partialOf={partialOf}
            onStartSide={startSide}
            projects={projects}
            presetCwd={newRunCwd || selectedFolder}
            onStartRun={startRun}
            onSend={handleSend}
            onStopRun={handleStopRun}
            onSwitchCrew={handleSwitchCrew}
            onOpenTranscript={(sessionId) => {
              chooseMode('studio');
              handleOpenTranscript(sessionId);
            }}
          />
        </div>
      )}

      {mode === 'studio' && (
      <div className="app__body">
        <Sidebar
          folders={folders}
          sessions={sessions}
          totalSessions={sessionTotal}
          providers={stats?.providers}
          selectedProvider={selectedProvider}
          onSelectProvider={handleSelectProvider}
          selectedFolder={selectedFolder}
          onSelectFolder={handleSelectFolder}
          onNewInFolder={(folder) => {
            setNewRunCwd(folder);
            selectRun(null);
            setView('live');
          }}
          selectedSession={selectedSession}
          onSelectSession={handleSelectSession}
          search={searchInput}
          onSearch={setSearchInput}
          imagesOnly={imagesOnly}
          onToggleImagesOnly={setImagesOnly}
          loading={loadingSessions}
        />

        <main className="main">
          <RunTabs
            runs={runList}
            activeId={activeRunId}
            onSelect={handleOpenRun}
            onPause={handleStopRun}
            onContinue={handleContinueRun}
            onRemove={handleRemoveRun}
            onNew={handleNewRun}
          />

          <nav className="tabs">
            <ModeSwitch mode={mode} onChange={chooseMode} />
            <button
              className={`tab${view === 'gallery' ? ' is-active' : ''}`}
              onClick={() => setView('gallery')}
            >
              Gallery
            </button>
            <button
              className={`tab${view === 'conversation' ? ' is-active' : ''}`}
              onClick={() => setView('conversation')}
              disabled={!selectedSession}
              title={!selectedSession ? 'Select a session first' : undefined}
            >
              Conversation
            </button>
            <button
              className={`tab${view === 'map' ? ' is-active' : ''}`}
              onClick={() => setView('map')}
              title="Replay a session's file activity as a live map"
            >
              Map
            </button>
            <button
              className={`tab${view === 'crew' ? ' is-active' : ''}`}
              onClick={() => setView('crew')}
              title="Define agents and put several of them on one goal"
            >
              Crew
              {missions.some((m) => MISSION_ACTIVE.includes(m.status)) && (
                <span className="tab__count">{missions.filter((m) => MISSION_ACTIVE.includes(m.status)).length}</span>
              )}
            </button>
            <button
              className={`tab${view === 'docs' ? ' is-active' : ''}`}
              onClick={() => setView('docs')}
              title="The technical documentation of the agent framework"
            >
              Docs
            </button>
            <button
              className={`tab${view === 'live' ? ' is-active' : ''}`}
              onClick={() => setView('live')}
              title="Work with an agent"
            >
              Live
              {runList.length > 0 && <span className="tab__count">{runList.length}</span>}
            </button>
          </nav>

          <div className="main__content" key={view}>
            {view === 'gallery' && (
              <Gallery
                selectedFolder={selectedFolder}
                selectedSession={selectedSession}
                selectedProvider={selectedProvider}
                refreshToken={refreshToken}
                onOpen={openLightbox}
              />
            )}
            {view === 'conversation' && (
              <Timeline
                sessionId={selectedSession}
                refreshToken={refreshToken}
                onOpenImage={openLightbox}
                onContinue={handleContinueSession}
                onOpenInstance={handleSelectSession}
                continuing={continuing}
              />
            )}
            {view === 'live' && (
              <RunView
                // Keyed by the run so switching tabs remounts and fades the pane
                // in, rather than swapping its contents in place.
                key={activeRunId || 'none'}
                run={activeRun}
                messages={runMessages}
                partialMessage={partialMessage}
                onAnswer={handleAnswer}
                answering={answering}
                activity={runActivity}
                activityVersion={activityVersion}
              />
            )}
            {view === 'map' && (
              <MapPage
                runs={runList}
                activityOf={activityOf}
                activityVersion={activityVersion}
                activeRunId={activeRunId}
                sessionId={selectedSession}
                missions={missions}
                focusMission={mapMission}
                pipelines={pipelines}
                focusPipeline={mapPipeline}
                onPipelineChange={upsertPipeline}
                onAnswer={answerPermission}
                onOpenRun={handleOpenRun}
                onSeedRun={seedRun}
              />
            )}
            {view === 'docs' && (
              <div className="docsview">
                <div className="docsview__bar">
                  <span>Agent Orchestration Framework — technical documentation, served by this app at /docs</span>
                  <a className="btn" href="/docs/" target="_blank" rel="noreferrer">
                    Open in its own window
                  </a>
                </div>
                <iframe className="docsview__frame" src="/docs/" title="Technical documentation" />
              </div>
            )}
            {view === 'crew' && (
              <CrewPage
                folders={folders}
                runs={runList}
                missions={missions}
                onMissionChange={upsertMission}
                onMissionRemoved={dropMission}
                onOpenRun={handleOpenRun}
                onAnswer={answerPermission}
                onWatch={(id) => {
                  setMapMission(id);
                  setView('map');
                }}
                onPipelineStarted={(pipeline) => {
                  upsertPipeline(pipeline);
                  setMapPipeline(pipeline.id);
                  setView('map');
                }}
                onStartSolo={(agent, cwd) => handleStartRun({ cwd, agentId: agent.id, title: agent.name })}
              />
            )}
          </div>

          {view === 'live' && (
            <Composer
              run={activeRun}
              projects={projects}
              presetCwd={newRunCwd || selectedFolder}
              sending={runSending}
              onStart={handleStartRun}
              onSend={handleSend}
              onStop={handleStopRun}
              onSwitchCrew={handleSwitchCrew}
              onOpenTranscript={handleOpenTranscript}
            />
          )}

          {view === 'conversation' && selectedSession && (
            <ContinueComposer
              sessionId={selectedSession}
              session={activeSession}
              sending={continuing}
              onContinue={handleContinueSession}
            />
          )}
        </main>
      </div>
      )}

      <Toast toast={compaction} onDismiss={dismissCompaction} />

      {lightbox && (
        <Lightbox
          images={lightboxImages}
          index={lightbox.index}
          onClose={() => setLightbox(null)}
          onNavigate={(index) => setLightbox((lb) => ({ ...lb, index }))}
        />
      )}
    </div>
  );
}
