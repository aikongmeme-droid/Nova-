import { useCallback, useEffect, useRef, useState } from 'react';
import { MessageCircle, X } from 'lucide-react';
import {
  type NovaMode,
  STAR_PACKAGES,
  type StarPackage,
  type StarPackageId,
  canActivateMicrophone,
  enrichBalanceState,
  getLocalDateKey,
  refreshDailyAllowance,
  resolveNovaMode,
} from './shared/billing';
import {
  NOVA_EMOTION_CATALOG,
  getEmotionSpec,
  inferEmotionFromText,
  selectEditorialThinkingEmotion,
  selectPostSpeechListeningEmotion,
} from './shared/emotions';
import { handleUserMessage, sanitizeUserMessage } from './shared/inputFilter';
import { HISTORY_CONTEXT_LIMIT, restoreFailedTurnSeconds } from './shared/aiFailover';
import {
  hasExplicitLanguageSwitchIntent,
  inferDominantLanguageWithConfidence,
  normalizeToBcp47,
  resolveMessagePlaybackLanguage,
  resolveNextConversationLanguage,
} from './shared/languageLock';
import {
  extractExplicitRememberFact,
  extractUserNameFact,
} from './shared/memoryHelpers';
import {
  DEFAULT_PERSONALITY_TRAITS,
  type PersonalityArchetypeId,
  type PersonalityTraits,
  getPersonalityArchetypeSpec,
  normalizePersonalityArchetype,
} from './shared/personality';
import {
  buildEmotionTimeline,
  resolveVoiceProsody,
  type EmotionTimelineCue,
  type VoiceProsodyProfile,
} from './shared/voiceProsody';
import {
  HistoryDrawer,
  HistoryMessage,
  MemoryFact,
} from './components/HistoryDrawer';
import { MicController, NovaVoiceStatus } from './components/MicController';
import { NovaVideoStage } from './components/NovaVideoStage';
import { TapRippleOverlay } from './components/TapRippleOverlay';
import { TelegramStarsModal } from './components/TelegramStarsModal';
import { TextFallbackDock } from './components/TextFallbackDock';
import { TopTimerBar } from './components/TopTimerBar';
import {
  PcmAudioPlayer,
  computeRmsLevel,
  createAudioContext,
  downsampleTo16k,
  encodePcm16ToWavBase64,
  float32ToPcm16Base64,
} from './utils/audio';
import {
  getClientIdentity,
  getTelegramWebApp,
  rotateWebIdentity,
  setStoredSessionToken,
} from './utils/clientIdentity';
import { SpeechSyncController } from './utils/speechSync';
import {
  type AudioNodesBundle,
  type VoiceInitPhase,
  disposeAudioNodes,
  evaluateAudioGraphHealth,
  formatConnectedAudioNodes,
  isMicPermissionDeniedError,
} from './utils/voicePipeline';
import { getSafeViteGeminiApiKey } from './utils/clientEnv';
import type { MinuteLedgerItem, PaymentHistoryItem } from './shared/userStateTypes';
import { loadLocalUserState, saveLocalUserState } from './utils/userStateStorage';
import { SILENCE_AUTO_STOP_MS, SilenceAutoStopTracker } from './utils/silenceTimeout';
import {
  buildKeepaliveUserStateBody,
  dispatchUserStateFlush,
} from './utils/unloadFlush';
import {
  VOICE_TTS_TIMEOUT_MS,
  type VoiceLoopEvent,
  type VoiceLoopState,
  mapVoiceStateToUiStatus,
  transitionVoiceLoopState,
} from './utils/voiceStateMachine';

interface BalanceState {
  freeSecondsRemaining: number;
  paidSecondsRemaining: number;
  totalSecondsRemaining: number;
  nextFreeResetAt?: number;
  secondsUntilDailyReset?: number;
  dailyFreeMinutes?: number;
  dayNumber?: number;
}

function mergeMonotonicOrCreditedBalance(
  prev: BalanceState,
  serverBal: BalanceState
): BalanceState {
  const hasPaidIncrease = serverBal.paidSecondsRemaining > prev.paidSecondsRemaining;
  const is24hReset =
    typeof serverBal.nextFreeResetAt === 'number' &&
    prev.nextFreeResetAt !== undefined &&
    serverBal.nextFreeResetAt > prev.nextFreeResetAt;
  if (
    hasPaidIncrease ||
    is24hReset ||
    serverBal.totalSecondsRemaining <= prev.totalSecondsRemaining
  ) {
    return serverBal;
  }
  return prev;
}

function hasLiveMicStream(stream: MediaStream | null): stream is MediaStream {
  return Boolean(
    stream &&
      stream.active !== false &&
      stream.getAudioTracks().some((t) => t.readyState === 'live')
  );
}

export default function App() {
  const identityRef = useRef(getClientIdentity());

  const [balanceLoaded, setBalanceLoaded] = useState<boolean>(false);
  const [balance, setBalance] = useState<BalanceState>(() => ({
    freeSecondsRemaining: 0,
    paidSecondsRemaining: 0,
    totalSecondsRemaining: 0,
    nextFreeResetAt: undefined,
    secondsUntilDailyReset: undefined,
  }));
  const balanceRef = useRef<BalanceState>(balance);
  const [starPackages, setStarPackages] = useState<readonly StarPackage[]>(STAR_PACKAGES);
  const [telegramBotUsername, setTelegramBotUsername] = useState<string | null>(null);
  const [history, setHistory] = useState<HistoryMessage[]>([]);
  const historyRef = useRef<HistoryMessage[]>([]);
  const [memories, setMemories] = useState<MemoryFact[]>([]);
  const memoriesRef = useRef<MemoryFact[]>([]);
  const [payments, setPayments] = useState<PaymentHistoryItem[]>([]);
  const paymentsRef = useRef<PaymentHistoryItem[]>([]);
  const [minuteLedger, setMinuteLedger] = useState<MinuteLedgerItem[]>([]);
  const minuteLedgerRef = useRef<MinuteLedgerItem[]>([]);
  const kvBoundRef = useRef<boolean>(false);
  const liveWsSupportedRef = useRef<boolean>(false);
  const stateHydratedRef = useRef<boolean>(false);
  const callElapsedSecondsRef = useRef<number>(0);
  const activeServerSessionStartedRef = useRef<boolean>(false);
  const inFlightTurnCountRef = useRef<number>(0);
  const heldTurnSecondsRef = useRef<number>(0);
  const [memoryEnabled, setMemoryEnabled] = useState<boolean>(true);
  const memoryEnabledRef = useRef<boolean>(true);
  const [subtitlesEnabled, setSubtitlesEnabled] = useState<boolean>(true);
  const subtitlesEnabledRef = useRef<boolean>(true);
  const [lockedLanguage, setLockedLanguage] = useState<string | null>(null);
  const lockedLanguageRef = useRef<string | null>(null);
  const [personalityArchetype, setPersonalityArchetype] =
    useState<PersonalityArchetypeId>('adaptive');
  const personalityArchetypeRef = useRef<PersonalityArchetypeId>('adaptive');
  const [personalityTraits, setPersonalityTraits] = useState<PersonalityTraits>({
    ...DEFAULT_PERSONALITY_TRAITS,
  });
  const personalityTraitsRef = useRef<PersonalityTraits>(personalityTraits);

  const [status, setStatus] = useState<NovaVoiceStatus>('idle');
  const [voiceState, setVoiceState] = useState<VoiceLoopState>('IDLE');
  const [voiceInitPhase, setVoiceInitPhase] = useState<VoiceInitPhase>('idle');
  const [audioNodesStatus, setAudioNodesStatus] = useState<string>('none');
  const [emotionId, setEmotionId] = useState<string>('friendlysmile');
  const [activeProsody, setActiveProsody] = useState<VoiceProsodyProfile>(() =>
    resolveVoiceProsody({ emotionId: 'friendlysmile' })
  );
  const [preloadEmotions, setPreloadEmotions] = useState<string[]>([]);
  const [userMood, setUserMood] = useState<string>('neutral');
  const [adaptedStyle, setAdaptedStyle] = useState<string>('Natural Blend');
  const [audioLevel, setAudioLevel] = useState<number>(0);
  const [subtitleText, setSubtitleText] = useState<string>('');

  const [starsModalOpen, setStarsModalOpen] = useState<boolean>(false);
  const [autoCheckoutPackageId, setAutoCheckoutPackageId] = useState<StarPackageId | null>(null);
  const [historyDrawerOpen, setHistoryDrawerOpen] = useState<boolean>(false);
  const [chatInitialSettingsOpen, setChatInitialSettingsOpen] = useState<boolean>(false);
  const [sendingText, setSendingText] = useState<boolean>(false);
  const [speakingMessageId, setSpeakingMessageId] = useState<number | null>(null);
  const speakingMessageIdRef = useRef<number | null>(null);
  const [micPermissionToast, setMicPermissionToast] = useState<string | null>(null);
  const micToastTimerRef = useRef<number | null>(null);

  // Singleton refs for real-time mic MediaStream, AudioContext, speech synthesis & WebSocket lifecycle
  const wsRef = useRef<WebSocket | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const mediaSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const zeroGainRef = useRef<GainNode | null>(null);
  const audioWatchdogTimerRef = useRef<number | null>(null);
  const trackEndedCleanupRef = useRef<(() => void) | null>(null);
  const playerRef = useRef<PcmAudioPlayer | null>(null);
  const speechSyncRef = useRef<SpeechSyncController>(new SpeechSyncController(''));
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const fallbackChunksRef = useRef<Blob[]>([]);
  const fallbackTimerRef = useRef<number | null>(null);
  const usingFallbackRef = useRef<boolean>(false);
  const isDirectLiveWsRef = useRef<boolean>(false);
  const foreignTurnBlockedRef = useRef<boolean>(false);
  const directLiveTranscriptRef = useRef<{ userText: string; assistantText: string }>({
    userText: '',
    assistantText: '',
  });
  const lastLiveUserTranscriptRef = useRef<string>('');
  const inFlightFallbackTurnRef = useRef<boolean>(false);
  const voiceSessionSeqRef = useRef<number>(0);
  const statusRef = useRef<NovaVoiceStatus>('idle');
  const voiceStateRef = useRef<VoiceLoopState>('IDLE');
  const isActiveRef = useRef<boolean>(false);
  const hasGreetedRef = useRef<boolean>(false);
  const currentEmotionRef = useRef<string>('friendlysmile');
  const secondaryEmotionTimerRef = useRef<number | null>(null);
  const liveReadyTimeoutRef = useRef<number | null>(null);
  const sessionReadyPromiseRef = useRef<Promise<void> | null>(null);
  const silenceTrackerRef = useRef<SilenceAutoStopTracker>(new SilenceAutoStopTracker());
  const hasFlushedUnloadRef = useRef<boolean>(false);

  useEffect(() => {
    statusRef.current = status;
  }, [status]);

  useEffect(() => {
    balanceRef.current = balance;
  }, [balance]);

  useEffect(() => {
    currentEmotionRef.current = emotionId;
  }, [emotionId]);

  useEffect(() => {
    personalityArchetypeRef.current = personalityArchetype;
  }, [personalityArchetype]);

  useEffect(() => {
    personalityTraitsRef.current = personalityTraits;
  }, [personalityTraits]);

  useEffect(() => {
    lockedLanguageRef.current = lockedLanguage;
  }, [lockedLanguage]);

  useEffect(() => {
    historyRef.current = history;
  }, [history]);

  useEffect(() => {
    memoriesRef.current = memories;
  }, [memories]);

  useEffect(() => {
    paymentsRef.current = payments;
  }, [payments]);

  useEffect(() => {
    minuteLedgerRef.current = minuteLedger;
  }, [minuteLedger]);

  useEffect(() => {
    memoryEnabledRef.current = memoryEnabled;
  }, [memoryEnabled]);

  useEffect(() => {
    subtitlesEnabledRef.current = subtitlesEnabled;
  }, [subtitlesEnabled]);

  const persistLocalSnapshot = useCallback(() => {
    if (!stateHydratedRef.current) return;
    saveLocalUserState({
      userId: identityRef.current.userId,
      telegram_user_id: identityRef.current.telegramUserId ?? null,
      balance: balanceRef.current,
      history: historyRef.current,
      memories: memoriesRef.current,
      payments: paymentsRef.current,
      minuteLedger: minuteLedgerRef.current,
      settings: {
        memoryEnabled: memoryEnabledRef.current,
        subtitlesEnabled: subtitlesEnabledRef.current,
        lockedLanguage: lockedLanguageRef.current,
        personalityArchetype: personalityArchetypeRef.current,
        personalityTraits: personalityTraitsRef.current,
      },
      updatedAt: Date.now(),
    });
  }, []);

  useEffect(() => {
    persistLocalSnapshot();
  }, [
    balance,
    history,
    memories,
    payments,
    minuteLedger,
    memoryEnabled,
    subtitlesEnabled,
    lockedLanguage,
    personalityArchetype,
    personalityTraits,
    persistLocalSnapshot,
  ]);

  const applyEmotionState = useCallback(
    (nextEmotionId: string, overrideProsody?: VoiceProsodyProfile) => {
      const resolvedId = getEmotionSpec(nextEmotionId).id;
      currentEmotionRef.current = resolvedId;
      setEmotionId(resolvedId);
      setActiveProsody(
        overrideProsody ??
          resolveVoiceProsody({
            emotionId: resolvedId,
            archetypeId: personalityArchetypeRef.current,
            traits: personalityTraitsRef.current,
          })
      );
    },
    []
  );

  const releaseAudioNodes = useCallback(() => {
    if (audioWatchdogTimerRef.current !== null) {
      window.clearTimeout(audioWatchdogTimerRef.current);
      audioWatchdogTimerRef.current = null;
    }
    const bundle: AudioNodesBundle = {
      source: mediaSourceRef.current,
      analyser: analyserRef.current,
      processor: processorRef.current,
      zeroGain: zeroGainRef.current,
    };
    disposeAudioNodes(bundle);
    mediaSourceRef.current = null;
    analyserRef.current = null;
    processorRef.current = null;
    zeroGainRef.current = null;
    setAudioNodesStatus('none');
  }, []);

  const dismissMicToast = useCallback(() => {
    if (micToastTimerRef.current !== null) {
      window.clearTimeout(micToastTimerRef.current);
      micToastTimerRef.current = null;
    }
    setMicPermissionToast(null);
  }, []);

  const showMicPermissionToast = useCallback((message: string) => {
    if (micToastTimerRef.current !== null) {
      window.clearTimeout(micToastTimerRef.current);
      micToastTimerRef.current = null;
    }
    setMicPermissionToast(message);
    micToastTimerRef.current = window.setTimeout(() => {
      micToastTimerRef.current = null;
      setMicPermissionToast(null);
    }, 9000);
  }, []);

  const stopAllAudioPipeline = useCallback(
    (options?: { isUnloading?: boolean; skipServerStop?: boolean }) => {
      const isUnloading = Boolean(options?.isUnloading);
      const skipServerStop = Boolean(options?.skipServerStop);
    const wasActiveSession =
      isActiveRef.current ||
      activeServerSessionStartedRef.current ||
      usingFallbackRef.current ||
      isDirectLiveWsRef.current ||
      Boolean(wsRef.current) ||
      Boolean(micStreamRef.current) ||
      Boolean(mediaRecorderRef.current) ||
      Boolean(audioCtxRef.current);

    if (!isUnloading) {
      setVoiceInitPhase('stopping');
    }
    isActiveRef.current = false;
    voiceStateRef.current = 'IDLE';
    statusRef.current = 'idle';
    voiceSessionSeqRef.current += 1;
    silenceTrackerRef.current.reset();
    foreignTurnBlockedRef.current = false;
    directLiveTranscriptRef.current = { userText: '', assistantText: '' };
    lastLiveUserTranscriptRef.current = '';

    if (liveReadyTimeoutRef.current !== null) {
      window.clearTimeout(liveReadyTimeoutRef.current);
      liveReadyTimeoutRef.current = null;
    }

    if (secondaryEmotionTimerRef.current !== null) {
      window.clearTimeout(secondaryEmotionTimerRef.current);
      secondaryEmotionTimerRef.current = null;
    }

    if (fallbackTimerRef.current !== null) {
      window.clearTimeout(fallbackTimerRef.current);
      fallbackTimerRef.current = null;
    }

    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      try {
        mediaRecorderRef.current.stop();
      } catch {
        // ignore
      }
    }
    mediaRecorderRef.current = null;
    fallbackChunksRef.current = [];

    // 2) Disconnect AudioWorkletNode / ScriptProcessorNode & close AudioContext
    releaseAudioNodes();

    if (audioCtxRef.current) {
      audioCtxRef.current.onstatechange = null;
      if (audioCtxRef.current.state !== 'closed') {
        void audioCtxRef.current.close().catch(() => {});
      }
      audioCtxRef.current = null;
    }

    // 1) Stop ALL microphone MediaStream tracks so OS/Telegram mic indicator turns off
    if (trackEndedCleanupRef.current) {
      trackEndedCleanupRef.current();
      trackEndedCleanupRef.current = null;
    }

    micStreamRef.current?.getTracks().forEach((track) => {
      try {
        track.stop();
      } catch {
        // ignore
      }
    });
    micStreamRef.current = null;

    // 3) Close WebSocket
    const wasFallback = usingFallbackRef.current;
    const wasDirectLiveWs = isDirectLiveWsRef.current;
    usingFallbackRef.current = false;
    isDirectLiveWsRef.current = false;
    const oldWs = wsRef.current;
    wsRef.current = null;
    const hadOpenLiveWs = Boolean(oldWs && oldWs.readyState === WebSocket.OPEN);
    if (oldWs) {
      oldWs.onopen = null;
      oldWs.onmessage = null;
      oldWs.onerror = null;
      oldWs.onclose = null;
      if (hadOpenLiveWs && !wasDirectLiveWs) {
        try {
          oldWs.send(JSON.stringify({ type: 'stop', micActive: false }));
        } catch {
          // ignore send errors on closing socket
        }
        if (isUnloading) {
          try {
            oldWs.close();
          } catch {
            // ignore
          }
        } else {
          window.setTimeout(() => {
            try {
              oldWs.close();
            } catch {
              // ignore
            }
          }, 120);
        }
      } else {
        try {
          oldWs.close();
        } catch {
          // ignore
        }
      }
    }

    speechSyncRef.current.cancelSynthesis();
    playerRef.current?.stop();
    speakingMessageIdRef.current = null;
    inFlightFallbackTurnRef.current = false;
    inFlightTurnCountRef.current = 0;
    heldTurnSecondsRef.current = 0;

    if (!isUnloading) {
      setSpeakingMessageId(null);
      setAudioLevel(0);
      setVoiceState('IDLE');
      setStatus('idle');
      setVoiceInitPhase('idle');
      applyEmotionState(getPersonalityArchetypeSpec(personalityArchetypeRef.current).idleEmotion);
    }

    const id = identityRef.current;
    const mergeServerBalanceOnStop = (serverBalance: BalanceState) => {
      setBalance((prev) => {
        const next = mergeMonotonicOrCreditedBalance(prev, serverBalance);
        balanceRef.current = next;
        return next;
      });
    };

    if (
      !skipServerStop &&
      stateHydratedRef.current &&
      wasActiveSession &&
      (id.sessionToken || id.tgInitData || id.telegramUserId)
    ) {
      const pendingSec = Math.max(0, Math.floor(callElapsedSecondsRef.current));
      const hadServerSession = activeServerSessionStartedRef.current;
      callElapsedSecondsRef.current = 0;
      activeServerSessionStartedRef.current = false;

      if (hadServerSession || pendingSec > 0) {
        const flushPayload = {
          userId: id.userId,
          telegramUserId: id.telegramUserId,
          tgInitData: id.tgInitData,
          sessionToken: id.sessionToken,
          tzOffsetMinutes: id.tzOffsetMinutes,
          remainingSeconds: balanceRef.current.totalSecondsRemaining,
          elapsedSeconds: pendingSec,
          ...(hadServerSession ? { sessionAction: 'stop' as const } : {}),
          settings: {
            lockedLanguage: lockedLanguageRef.current,
          },
          history: historyRef.current,
        };

        if (isUnloading) {
          hasFlushedUnloadRef.current = true;
          persistLocalSnapshot();
          dispatchUserStateFlush({
            payload: flushPayload,
            preferBeacon: true,
          });
          return;
        }

        void fetch('/api/user-state', {
          method: 'POST',
          keepalive: true,
          headers: {
            'Content-Type': 'application/json',
            ...(id.sessionToken ? { 'x-nova-session': id.sessionToken } : {}),
          },
          body: buildKeepaliveUserStateBody(flushPayload),
        })
          .then((r) => (r.ok ? r.json() : null))
          .then((data) => {
            if (data?.balance) mergeServerBalanceOnStop(data.balance as BalanceState);
            if (Array.isArray(data?.payments)) setPayments(data.payments);
            if (Array.isArray(data?.minuteLedger)) setMinuteLedger(data.minuteLedger);
            if (Array.isArray(data?.history)) setHistory(data.history);
            if (Array.isArray(data?.memories)) setMemories(data.memories);
          })
          .catch(() => {
            if (pendingSec > 0) {
              callElapsedSecondsRef.current += pendingSec;
            }
            if (hadServerSession) {
              activeServerSessionStartedRef.current = true;
            }
          });
      }
    }
  }, [applyEmotionState, persistLocalSnapshot, releaseAudioNodes]);

  const syncStatus = useCallback(
    (next: NovaVoiceStatus | ((prev: NovaVoiceStatus) => NovaVoiceStatus)) => {
      const updateStateMachine = (resolvedStatus: NovaVoiceStatus) => {
        const mappedState: VoiceLoopState =
          resolvedStatus === 'speaking'
            ? 'SPEAKING'
            : resolvedStatus === 'thinking'
              ? 'THINKING'
              : resolvedStatus === 'listening' || resolvedStatus === 'connecting'
                ? 'LISTENING'
                : 'IDLE';
        voiceStateRef.current = mappedState;
        setVoiceState(mappedState);
      };

      if (typeof next === 'function') {
        setStatus((prev) => {
          const resolved = next(prev);
          statusRef.current = resolved;
          updateStateMachine(resolved);
          if (resolved !== 'listening') {
            silenceTrackerRef.current.reset();
          }
          return resolved;
        });
      } else {
        statusRef.current = next;
        updateStateMachine(next);
        if (next !== 'listening') {
          silenceTrackerRef.current.reset();
        }
        setStatus(next);
      }
    },
    []
  );

  const dispatchVoiceEvent = useCallback(
    (event: VoiceLoopEvent) => {
      const nextState = transitionVoiceLoopState(voiceStateRef.current, event, {
        totalSecondsRemaining: balanceRef.current.totalSecondsRemaining,
        stopRequested: !isActiveRef.current && event.type !== 'START_SESSION',
      });
      voiceStateRef.current = nextState;
      setVoiceState(nextState);
      const nextStatus = mapVoiceStateToUiStatus(nextState);
      statusRef.current = nextStatus;
      if (nextStatus !== 'listening') {
        silenceTrackerRef.current.reset();
      }
      setStatus(nextStatus);
      return nextState;
    },
    []
  );

  // Initialize Telegram WebApp + persistent server session
  useEffect(() => {
    const tg = getTelegramWebApp();
    try {
      tg?.ready?.();
      tg?.expand?.();
    } catch {
      // ignore outside Telegram
    }
    identityRef.current = getClientIdentity();

    const player = new PcmAudioPlayer({
      onLevelChange: (lvl) => {
        if (statusRef.current === 'speaking') {
          setAudioLevel(lvl);
        }
      },
      onPlaybackStateChange: (playing) => {
        if (playing) {
          syncStatus('speaking');
        } else if (statusRef.current === 'speaking') {
          if (isActiveRef.current) {
            syncStatus('listening');
            applyEmotionState(selectPostSpeechListeningEmotion(currentEmotionRef.current).id);
          } else {
            syncStatus('idle');
          }
        }
      },
    });
    playerRef.current = player;

    const applyServerStatePayload = (data: Record<string, unknown>) => {
      if (typeof data.kvBound === 'boolean') {
        kvBoundRef.current = data.kvBound;
      }
      if (typeof data.liveWsSupported === 'boolean') {
        liveWsSupportedRef.current = data.liveWsSupported;
      }
      if (typeof data.userId === 'string' && data.userId) {
        identityRef.current.userId = data.userId;
      }
      if (typeof data.telegram_user_id === 'string' && data.telegram_user_id) {
        identityRef.current.telegramUserId = data.telegram_user_id;
      }
      if (typeof data.sessionToken === 'string' && data.sessionToken && identityRef.current.userId) {
        identityRef.current.sessionToken = data.sessionToken;
        setStoredSessionToken(identityRef.current.userId, data.sessionToken);
      }
      if (data.balance && typeof data.balance === 'object') {
        const srvBal = data.balance as BalanceState;
        balanceRef.current = srvBal;
        setBalance(srvBal);
      } else if (typeof data.remainingSeconds === 'number' && Number.isFinite(data.remainingSeconds)) {
        const total = Math.max(0, Math.floor(data.remainingSeconds));
        const fallbackBal: BalanceState = {
          freeSecondsRemaining: total,
          paidSecondsRemaining: 0,
          totalSecondsRemaining: total,
        };
        balanceRef.current = fallbackBal;
        setBalance(fallbackBal);
      }
      if (Array.isArray(data.starPackages) && data.starPackages.length > 0) {
        setStarPackages(data.starPackages as readonly StarPackage[]);
      }
      if (typeof data.telegramBotUsername === 'string' && data.telegramBotUsername) {
        setTelegramBotUsername(data.telegramBotUsername);
      }
      if (Array.isArray(data.history)) setHistory(data.history as HistoryMessage[]);
      if (Array.isArray(data.memories)) setMemories(data.memories as MemoryFact[]);
      if (Array.isArray(data.payments)) setPayments(data.payments as PaymentHistoryItem[]);
      if (Array.isArray(data.minuteLedger) || Array.isArray(data.balanceHistory)) {
        setMinuteLedger((data.minuteLedger ?? data.balanceHistory) as MinuteLedgerItem[]);
      }
      if (data.settings && typeof data.settings === 'object') {
        const s = data.settings as Record<string, unknown>;
        setMemoryEnabled(Boolean(s.memoryEnabled));
        setSubtitlesEnabled(Boolean(s.subtitlesEnabled));
        if (s.lockedLanguage === null) {
          lockedLanguageRef.current = null;
          setLockedLanguage(null);
        } else if (typeof s.lockedLanguage === 'string' && s.lockedLanguage) {
          lockedLanguageRef.current = s.lockedLanguage;
          setLockedLanguage(s.lockedLanguage);
          speechSyncRef.current.setLanguage(s.lockedLanguage);
        }
        if (typeof s.personalityArchetype === 'string' && s.personalityArchetype) {
          const normalized = normalizePersonalityArchetype(s.personalityArchetype);
          personalityArchetypeRef.current = normalized;
          setPersonalityArchetype(normalized);
          const spec = getPersonalityArchetypeSpec(normalized);
          setAdaptedStyle(spec.label);
          if (!isActiveRef.current) {
            applyEmotionState(spec.idleEmotion);
          }
        }
        if (s.personalityTraits && typeof s.personalityTraits === 'object') {
          const traits = s.personalityTraits as PersonalityTraits;
          personalityTraitsRef.current = traits;
          setPersonalityTraits(traits);
        }
      }
    };

    const cachedLocal = loadLocalUserState(identityRef.current.userId);

    const initSession = async () => {
      const idState = identityRef.current;

      // 1. Always query GET /api/user-state FIRST with telegram_user_id / initData before initializing timer
      let stateData: Record<string, unknown> | null = null;
      if (idState.telegramUserId || idState.tgInitData || idState.sessionToken) {
        const stateRes = await fetch(
          `/api/user-state?telegram_user_id=${encodeURIComponent(
            idState.telegramUserId || ''
          )}&userId=${encodeURIComponent(idState.userId)}&tgInitData=${encodeURIComponent(
            idState.tgInitData
          )}&first_name=${encodeURIComponent(
            idState.firstName || ''
          )}&tzOffsetMinutes=${idState.tzOffsetMinutes}`,
          {
            headers: idState.sessionToken ? { 'x-nova-session': idState.sessionToken } : undefined,
          }
        );
        const stateCt = stateRes.headers.get('content-type') || '';
        if (stateRes.ok && stateCt.includes('application/json')) {
          stateData = (await stateRes.json()) as Record<string, unknown>;
        } else if (stateRes.status !== 401) {
          throw new Error('Failed to load NOVA balance from server.');
        }
      }

      // 2. Fallback to POST /api/session only when unauthorized (e.g. fresh web browser or expired token)
      if (!stateData) {
        const attemptSession = async (idArg: typeof identityRef.current) => {
          return fetch('/api/session', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(idArg.sessionToken ? { 'x-nova-session': idArg.sessionToken } : {}),
            },
            body: JSON.stringify({
              userId: idArg.userId,
              telegram_user_id: idArg.telegramUserId,
              first_name: idArg.firstName,
              tgInitData: idArg.tgInitData,
              tzOffsetMinutes: idArg.tzOffsetMinutes,
            }),
          });
        };

        let sessRes = await attemptSession(identityRef.current);
        if (sessRes.status === 401 && !identityRef.current.isTelegramMiniApp) {
          identityRef.current = rotateWebIdentity();
          sessRes = await attemptSession(identityRef.current);
        }
        const sessCt = sessRes.headers.get('content-type') || '';
        if (!sessRes.ok || !sessCt.includes('application/json')) {
          const hasPublicKey = Boolean(getSafeViteGeminiApiKey());
          throw new Error(
            hasPublicKey
              ? 'Backend /api/session is unavailable on this static host.'
              : 'Failed to initialize NOVA session.'
          );
        }
        stateData = (await sessRes.json()) as Record<string, unknown>;
      }

      applyServerStatePayload(stateData);

      // Push offline local history ONLY if non-empty local cache has messages server lacks (never push balance/1800)
      const resolvedUid = identityRef.current.userId;
      const localAfterId = loadLocalUserState(resolvedUid);
      const serverHistLen = Array.isArray(stateData.history) ? stateData.history.length : 0;
      if (localAfterId && localAfterId.history.length > serverHistLen) {
        try {
          const syncRes = await fetch('/api/user-state', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(identityRef.current.sessionToken
                ? { 'x-nova-session': identityRef.current.sessionToken }
                : {}),
            },
            body: JSON.stringify({
              userId: resolvedUid,
              telegram_user_id: identityRef.current.telegramUserId,
              tgInitData: identityRef.current.tgInitData,
              tzOffsetMinutes: identityRef.current.tzOffsetMinutes,
              history: localAfterId.history,
            }),
          });
          if (syncRes.ok) {
            const syncedData = (await syncRes.json()) as Record<string, unknown>;
            applyServerStatePayload(syncedData);
          }
        } catch {
          // ignore transient history sync error
        }
      }

      stateHydratedRef.current = true;
      setBalanceLoaded(true);
    };

    const sessionPromise = initSession().catch(() => {
      if (cachedLocal) {
        const refreshedLocal = enrichBalanceState(
          refreshDailyAllowance(
            {
              userId: cachedLocal.userId,
              lastResetDate: getLocalDateKey(
                identityRef.current.tzOffsetMinutes,
                new Date(cachedLocal.updatedAt || Date.now())
              ),
              freeSecondsRemaining: cachedLocal.balance.freeSecondsRemaining,
              paidSecondsRemaining: cachedLocal.balance.paidSecondsRemaining,
              nextFreeResetAt: cachedLocal.balance.nextFreeResetAt,
            },
            getLocalDateKey(identityRef.current.tzOffsetMinutes)
          )
        );
        balanceRef.current = refreshedLocal;
        setBalance(refreshedLocal);
        if (cachedLocal.history.length > 0) setHistory(cachedLocal.history);
        if (cachedLocal.memories.length > 0) setMemories(cachedLocal.memories);
        if (cachedLocal.payments.length > 0) setPayments(cachedLocal.payments);
        if (cachedLocal.minuteLedger.length > 0) setMinuteLedger(cachedLocal.minuteLedger);
        setMemoryEnabled(Boolean(cachedLocal.settings.memoryEnabled));
        setSubtitlesEnabled(Boolean(cachedLocal.settings.subtitlesEnabled));
      }
      stateHydratedRef.current = true;
      setBalanceLoaded(true);
    });
    sessionReadyPromiseRef.current = sessionPromise;

    return () => {
      if (micToastTimerRef.current !== null) {
        window.clearTimeout(micToastTimerRef.current);
        micToastTimerRef.current = null;
      }
      stopAllAudioPipeline({ isUnloading: true });
      player.dispose();
    };
  }, [applyEmotionState, stopAllAudioPipeline, syncStatus]);

  // Automatically disconnect microphone and persist remainingSeconds if user refreshes, closes, hides, or reloads page without tapping Stop Mic
  useEffect(() => {
    const hasOpenMicHardware = () =>
      isActiveRef.current ||
      usingFallbackRef.current ||
      isDirectLiveWsRef.current ||
      Boolean(wsRef.current) ||
      Boolean(micStreamRef.current) ||
      Boolean(mediaRecorderRef.current) ||
      Boolean(audioCtxRef.current);

    const flushAndStopMic = (isUnloading: boolean) => {
      if (isUnloading && hasFlushedUnloadRef.current) {
        return;
      }
      if (hasOpenMicHardware() || activeServerSessionStartedRef.current || callElapsedSecondsRef.current > 0) {
        stopAllAudioPipeline({ isUnloading });
        return;
      }
      if (!stateHydratedRef.current) return;
      persistLocalSnapshot();
    };

    const onVisibilityChange = () => {
      if (document.hidden) {
        flushAndStopMic(false);
      } else {
        hasFlushedUnloadRef.current = false;
      }
    };
    const onUnloadOrRefresh = () => {
      flushAndStopMic(true);
    };
    const onPageShow = () => {
      hasFlushedUnloadRef.current = false;
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    document.addEventListener('freeze', onUnloadOrRefresh);
    window.addEventListener('beforeunload', onUnloadOrRefresh);
    window.addEventListener('pagehide', onUnloadOrRefresh);
    window.addEventListener('unload', onUnloadOrRefresh);
    window.addEventListener('pageshow', onPageShow);

    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      document.removeEventListener('freeze', onUnloadOrRefresh);
      window.removeEventListener('beforeunload', onUnloadOrRefresh);
      window.removeEventListener('pagehide', onUnloadOrRefresh);
      window.removeEventListener('unload', onUnloadOrRefresh);
      window.removeEventListener('pageshow', onPageShow);
    };
  }, [persistLocalSnapshot, stopAllAudioPipeline]);

  // Local 1-second smooth countdown ONLY while microphone voice session is actively running
  const isMicActive =
    isActiveRef.current &&
    (status === 'connecting' ||
      status === 'listening' ||
      status === 'thinking' ||
      status === 'speaking');

  const isMicBillingActive =
    isActiveRef.current &&
    (status === 'listening' || status === 'thinking' || status === 'speaking');

  useEffect(() => {
    if (!isMicBillingActive) return;

    const tick = window.setInterval(() => {
      if (inFlightTurnCountRef.current > 0) {
        heldTurnSecondsRef.current += 1;
      } else {
        callElapsedSecondsRef.current += 1;
      }
      setBalance((prev) => {
        if (prev.totalSecondsRemaining <= 1) {
          return {
            ...prev,
            freeSecondsRemaining: 0,
            paidSecondsRemaining: 0,
            totalSecondsRemaining: 0,
          };
        }
        const nextTotal = prev.totalSecondsRemaining - 1;
        const nextFree =
          prev.freeSecondsRemaining > 0 ? prev.freeSecondsRemaining - 1 : 0;
        const nextPaid =
          prev.freeSecondsRemaining > 0
            ? prev.paidSecondsRemaining
            : Math.max(0, prev.paidSecondsRemaining - 1);
        return {
          ...prev,
          freeSecondsRemaining: nextFree,
          paidSecondsRemaining: nextPaid,
          totalSecondsRemaining: nextTotal,
        };
      });
    }, 1000);

    return () => window.clearInterval(tick);
  }, [isMicBillingActive]);

  useEffect(() => {
    if (!balanceLoaded || balance.totalSecondsRemaining > 0) return;
    if (!isActiveRef.current) return;

    stopAllAudioPipeline();
    setAutoCheckoutPackageId(null);
    setStarsModalOpen(true);
  }, [balanceLoaded, balance.totalSecondsRemaining, stopAllAudioPipeline]);

  // Automatically disconnect microphone if user remains silent for more than 30 seconds while listening
  useEffect(() => {
    if (!isMicActive) {
      silenceTrackerRef.current.reset();
      return;
    }

    const silenceCheckInterval = window.setInterval(() => {
      if (!isActiveRef.current) return;
      if (
        silenceTrackerRef.current.checkElapsed({
          status: statusRef.current,
          nowMs: Date.now(),
          timeoutMs: SILENCE_AUTO_STOP_MS,
        })
      ) {
        stopAllAudioPipeline();
      }
    }, 500);

    return () => window.clearInterval(silenceCheckInterval);
  }, [isMicActive, stopAllAudioPipeline]);

  const refreshHistoryFromServer = useCallback(async () => {
    if (!stateHydratedRef.current) return;
    try {
      const { userId, telegramUserId, tgInitData, sessionToken, tzOffsetMinutes } =
        identityRef.current;
      const res = await fetch(
        `/api/user-state?telegram_user_id=${encodeURIComponent(
          telegramUserId || ''
        )}&userId=${encodeURIComponent(userId)}&tgInitData=${encodeURIComponent(
          tgInitData
        )}&tzOffsetMinutes=${tzOffsetMinutes}`,
        {
          headers: sessionToken ? { 'x-nova-session': sessionToken } : undefined,
        }
      );
      if (!res.ok) return;
      const data = await res.json();
      if (data.balance) {
        const serverBal = data.balance as BalanceState;
        setBalance((prev) => {
          const next = mergeMonotonicOrCreditedBalance(prev, serverBal);
          balanceRef.current = next;
          return next;
        });
      }
      if (Array.isArray(data.history)) setHistory(data.history);
      if (Array.isArray(data.memories)) setMemories(data.memories);
      if (Array.isArray(data.payments)) setPayments(data.payments);
      if (Array.isArray(data.minuteLedger) || Array.isArray(data.balanceHistory)) {
        setMinuteLedger(data.minuteLedger ?? data.balanceHistory);
      }
    } catch {
      // ignore
    }
  }, []);

  const blobToBase64 = (blob: Blob): Promise<string> =>
    new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => {
        const result = String(reader.result || '');
        const idx = result.indexOf(',');
        resolve(idx >= 0 ? result.slice(idx + 1) : result);
      };
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });

  const runTurnRequest = useCallback(
    async (payload: {
      textInput?: string;
      audioBase64?: string;
      audioMimeType?: string;
      elapsedSeconds?: number;
      fromVoiceSession?: boolean;
      awaitPlayback?: boolean;
    }) => {
      if (secondaryEmotionTimerRef.current !== null) {
        window.clearTimeout(secondaryEmotionTimerRef.current);
        secondaryEmotionTimerRef.current = null;
      }

      playerRef.current?.stop();
      speechSyncRef.current.cancelSynthesis();
      speakingMessageIdRef.current = null;
      setSpeakingMessageId(null);

      const { userId, telegramUserId, tgInitData, sessionToken, tzOffsetMinutes } =
        identityRef.current;
      const turnSessionSeq = voiceSessionSeqRef.current;
      if (payload.fromVoiceSession) {
        dispatchVoiceEvent({ type: 'RECOGNITION_TRANSCRIPT' });
      }
      const thinkingEmotion = payload.textInput
        ? selectEditorialThinkingEmotion(payload.textInput).id
        : 'readingthoughtfully';
      applyEmotionState(thinkingEmotion);

      const hintLanguage = lockedLanguageRef.current || '';
      const trackVoiceBilling = Boolean(payload.fromVoiceSession);
      const preTurnBalanceSnapshot = trackVoiceBilling ? { ...balanceRef.current } : null;

      if (trackVoiceBilling) {
        inFlightTurnCountRef.current += 1;
      }

      const refundFailedHeldTurnSeconds = () => {
        if (!trackVoiceBilling) return;
        const refund = heldTurnSecondsRef.current;
        heldTurnSecondsRef.current = 0;
        if (refund > 0) {
          setBalance((prev) => {
            const restored = restoreFailedTurnSeconds(prev, refund, preTurnBalanceSnapshot);
            balanceRef.current = restored;
            return restored;
          });
        }
      };

      let data: Record<string, any> = {};
      try {
        let res: Response;
        try {
          res = await fetch('/api/chat', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(sessionToken ? { 'x-nova-session': sessionToken } : {}),
            },
            signal: AbortSignal.timeout(20000),
            body: JSON.stringify({
              userId,
              telegram_user_id: telegramUserId,
              tgInitData,
              tzOffsetMinutes,
              hintLanguage,
              lockedLanguage: lockedLanguageRef.current,
              personalityArchetype: personalityArchetypeRef.current,
              personalityTraits: personalityTraitsRef.current,
              clientHistory: historyRef.current.slice(-HISTORY_CONTEXT_LIMIT),
              // Keep /api/chat sub-second JSON response; voice playback fetches /api/tts or falls back to speechSynthesis cleanly with 5s timeout
              generateVoice: false,
              textInput: payload.textInput,
              audioBase64: payload.audioBase64,
              audioMimeType: payload.audioMimeType,
              elapsedSeconds: payload.fromVoiceSession ? 0 : payload.elapsedSeconds,
            }),
          });
        } catch {
          refundFailedHeldTurnSeconds();
          if (payload.fromVoiceSession && isActiveRef.current && balanceRef.current.totalSecondsRemaining > 0) {
            dispatchVoiceEvent({ type: 'AI_TURN_FAILED' });
            applyEmotionState('activelistening');
          } else if (!isActiveRef.current) {
            dispatchVoiceEvent({ type: 'STOP_SESSION' });
            applyEmotionState('friendlysmile');
          }
          return;
        }

        const rawResponseText = await res.text().catch(() => '');
        try {
          data = rawResponseText ? (JSON.parse(rawResponseText) as Record<string, any>) : {};
        } catch {
          data = {};
        }

        if (res.status === 402 || data.code === 'TIME_EXHAUSTED') {
          heldTurnSecondsRef.current = 0;
          if (data.balance) setBalance(data.balance as BalanceState);
          dispatchVoiceEvent({ type: 'TIME_EXHAUSTED' });
          stopAllAudioPipeline();
          return;
        }

        if (!res.ok || data.ok === false) {
          refundFailedHeldTurnSeconds();
          if (payload.fromVoiceSession && isActiveRef.current && balanceRef.current.totalSecondsRemaining > 0) {
            dispatchVoiceEvent({ type: 'AI_TURN_FAILED' });
            applyEmotionState('activelistening');
          } else if (!isActiveRef.current) {
            dispatchVoiceEvent({ type: 'STOP_SESSION' });
            applyEmotionState('friendlysmile');
          }
          return;
        }

        if (data.ignored) {
          refundFailedHeldTurnSeconds();
          if (isActiveRef.current) {
            dispatchVoiceEvent({ type: 'AI_TURN_FAILED' });
            applyEmotionState('activelistening');
          } else {
            dispatchVoiceEvent({ type: 'STOP_SESSION' });
            applyEmotionState('friendlysmile');
          }
          return;
        }

        if (trackVoiceBilling && heldTurnSecondsRef.current > 0) {
          callElapsedSecondsRef.current += heldTurnSecondsRef.current;
          heldTurnSecondsRef.current = 0;
        }
      } finally {
        if (trackVoiceBilling) {
          inFlightTurnCountRef.current = Math.max(0, inFlightTurnCountRef.current - 1);
        }
      }

      if (data.balance) {
        const serverBal = data.balance as BalanceState;
        setBalance((prev) => {
          const next = mergeMonotonicOrCreditedBalance(prev, serverBal);
          balanceRef.current = next;
          return next;
        });
      }
      if (Array.isArray(data.history)) {
        historyRef.current = data.history as HistoryMessage[];
        setHistory(data.history as HistoryMessage[]);
      }
      if (Array.isArray(data.memories)) {
        memoriesRef.current = data.memories as MemoryFact[];
        setMemories(data.memories as MemoryFact[]);
      }
      if (Array.isArray(data.payments)) {
        paymentsRef.current = data.payments as PaymentHistoryItem[];
        setPayments(data.payments as PaymentHistoryItem[]);
      }
      if (Array.isArray(data.minuteLedger)) {
        minuteLedgerRef.current = data.minuteLedger as MinuteLedgerItem[];
        setMinuteLedger(data.minuteLedger as MinuteLedgerItem[]);
      }
      if (data.lockedLanguage) {
        lockedLanguageRef.current = data.lockedLanguage;
        setLockedLanguage(data.lockedLanguage);
        speechSyncRef.current.setLanguage(data.lockedLanguage);
        hasGreetedRef.current = true;
      }
      if (data.userMood) setUserMood(data.userMood);
      if (data.adaptedStyle) setAdaptedStyle(data.adaptedStyle);
      if (data.personalityArchetype) {
        const normalized = normalizePersonalityArchetype(data.personalityArchetype);
        personalityArchetypeRef.current = normalized;
        setPersonalityArchetype(normalized);
      }
      if (data.personalityTraits) {
        setPersonalityTraits(data.personalityTraits);
      }

      let resolvedPrimaryId = 'friendlysmile';
      if (data.emotionId) {
        resolvedPrimaryId = getEmotionSpec(data.emotionId).id;
        setEmotionId(resolvedPrimaryId);
      } else if (data.reply) {
        resolvedPrimaryId = inferEmotionFromText(data.reply, 'assistant').id;
        setEmotionId(resolvedPrimaryId);
      }

      const resolvedArchetype = normalizePersonalityArchetype(
        data.personalityArchetype ?? personalityArchetypeRef.current
      );
      const turnProsody: VoiceProsodyProfile =
        data.voiceProsody ??
        resolveVoiceProsody({
          emotionId: resolvedPrimaryId,
          archetypeId: resolvedArchetype,
          traits: data.personalityTraits,
        });
      setActiveProsody(turnProsody);

      const timeline: EmotionTimelineCue[] =
        Array.isArray(data.emotionTimeline) && data.emotionTimeline.length > 0
          ? data.emotionTimeline
          : buildEmotionTimeline({
              replyText: data.reply || '',
              primaryEmotionId: resolvedPrimaryId,
              secondaryEmotionId: data.secondaryEmotionId,
              archetypeId: resolvedArchetype,
            });

      setPreloadEmotions(timeline.map((c) => c.emotionId));

      let lastCueIdx = 0;
      const onPlaybackProgress = (progress: number) => {
        for (let i = lastCueIdx + 1; i < timeline.length; i++) {
          if (progress >= timeline[i].atProgress) {
            lastCueIdx = i;
            setEmotionId(timeline[i].emotionId);
            setActiveProsody(timeline[i].prosody);
          }
        }
      };

      if (data.reply) {
        setSubtitleText(data.reply);
      }

      const shouldAwaitPlayback = payload.awaitPlayback !== false;
      const shouldSpeakOutLoud = Boolean(payload.fromVoiceSession) && balanceRef.current.totalSecondsRemaining > 0;

      if (data.reply && shouldSpeakOutLoud && isActiveRef.current && voiceSessionSeqRef.current === turnSessionSeq) {
        dispatchVoiceEvent({ type: 'AI_REPLY_RECEIVED', shouldSpeak: true });

        const playReplyWith5sTimeout = async () => {
          const replyLang = data.lockedLanguage || data.detectedLanguage;
          const startedAt = Date.now();
          let audioToPlay = typeof data.audioBase64 === 'string' ? data.audioBase64 : '';

          if (!audioToPlay) {
            try {
              const ttsRes = await fetch('/api/tts', {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  ...(sessionToken ? { 'x-nova-session': sessionToken } : {}),
                },
                signal: AbortSignal.timeout(VOICE_TTS_TIMEOUT_MS),
                body: JSON.stringify({
                  userId,
                  telegram_user_id: telegramUserId,
                  tgInitData,
                  text: data.reply,
                  language: replyLang,
                  emotion: resolvedPrimaryId,
                }),
              });
              if (ttsRes.ok) {
                const ttsJson = (await ttsRes.json().catch(() => ({}))) as { audioBase64?: string };
                if (typeof ttsJson.audioBase64 === 'string' && ttsJson.audioBase64) {
                  audioToPlay = ttsJson.audioBase64;
                }
              }
            } catch {
              // /api/tts failed or hit 5s timeout -> fall through cleanly
            }
          }

          if (!isActiveRef.current || voiceSessionSeqRef.current !== turnSessionSeq) {
            return;
          }

          if (audioToPlay && playerRef.current) {
            try {
              await playerRef.current.playWavBase64(audioToPlay, {
                playbackRate: turnProsody.wavPlaybackRate,
                onProgress: (progress) => onPlaybackProgress(progress),
              });
              return;
            } catch {
              // AudioContext playback failed -> fall back to browser speechSynthesis
            }
          }

          const remainingBudgetMs = VOICE_TTS_TIMEOUT_MS - (Date.now() - startedAt);
          if (remainingBudgetMs <= 500) {
            // 5s TTS timeout budget already reached; return immediately to LISTENING
            return;
          }

          await speechSyncRef.current.speakWithSynthesis(data.reply, replyLang, {
            rate: turnProsody.speakingRate,
            pitch: turnProsody.pitchShift,
            maxDurationMs: remainingBudgetMs,
            onProgress: (progress) => onPlaybackProgress(progress),
          });
        };

        const playbackPromise = playReplyWith5sTimeout().finally(() => {
          if (isActiveRef.current && voiceSessionSeqRef.current === turnSessionSeq) {
            dispatchVoiceEvent({ type: 'TTS_COMPLETED' });
            applyEmotionState(selectPostSpeechListeningEmotion(currentEmotionRef.current).id);
          } else if (!isActiveRef.current) {
            dispatchVoiceEvent({ type: 'STOP_SESSION' });
          }
        });

        if (shouldAwaitPlayback) {
          await playbackPromise;
        }
      } else {
        if (!isActiveRef.current) {
          dispatchVoiceEvent({ type: 'STOP_SESSION' });
        } else if (payload.fromVoiceSession) {
          dispatchVoiceEvent({ type: 'AI_REPLY_RECEIVED', shouldSpeak: false });
        }
        const nextCue = timeline[1];
        if (nextCue && nextCue.emotionId !== resolvedPrimaryId) {
          secondaryEmotionTimerRef.current = window.setTimeout(() => {
            secondaryEmotionTimerRef.current = null;
            applyEmotionState(nextCue.emotionId, nextCue.prosody);
          }, 2200);
        }
      }
    },
    [applyEmotionState, dispatchVoiceEvent, stopAllAudioPipeline]
  );

  const setMicTracksEnabled = useCallback((enabled: boolean) => {
    const stream = micStreamRef.current;
    if (!stream) return;
    for (const track of stream.getAudioTracks()) {
      if (track.readyState === 'live') {
        track.enabled = enabled;
      }
    }
  }, []);

  // Singleton MediaStream acquisition: calls getUserMedia ONLY ONCE per session while tracks remain live
  const acquireOrReuseMicStream = useCallback(
    async (
      sessionSeq: number
    ): Promise<{ stream: MediaStream | null; permissionDenied: boolean }> => {
      if (hasLiveMicStream(micStreamRef.current)) {
        for (const track of micStreamRef.current.getAudioTracks()) {
          if (track.readyState === 'live') {
            track.enabled = true;
          }
        }
        return { stream: micStreamRef.current, permissionDenied: false };
      }

      if (
        typeof navigator === 'undefined' ||
        !navigator.mediaDevices ||
        typeof navigator.mediaDevices.getUserMedia !== 'function'
      ) {
        return { stream: null, permissionDenied: false };
      }

      let stream: MediaStream;
      try {
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            audio: {
              echoCancellation: true,
              noiseSuppression: true,
              autoGainControl: true,
            },
          });
        } catch (constraintErr) {
          if (isMicPermissionDeniedError(constraintErr)) {
            throw constraintErr;
          }
          stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        }
      } catch (err) {
        return {
          stream: null,
          permissionDenied: isMicPermissionDeniedError(err),
        };
      }

      if (!isActiveRef.current || voiceSessionSeqRef.current !== sessionSeq) {
        for (const track of stream.getTracks()) {
          track.stop();
        }
        return { stream: null, permissionDenied: false };
      }

      const audioTracks = stream.getAudioTracks();
      if (audioTracks.length === 0) {
        for (const track of stream.getTracks()) {
          track.stop();
        }
        return { stream: null, permissionDenied: false };
      }

      if (trackEndedCleanupRef.current) {
        trackEndedCleanupRef.current();
        trackEndedCleanupRef.current = null;
      }

      micStreamRef.current = stream;
      const handleTrackEnded = () => {
        if (micStreamRef.current !== stream) return;
        if (!isActiveRef.current) return;
        stopAllAudioPipeline();
        syncStatus('idle');
      };
      for (const track of audioTracks) {
        track.addEventListener('ended', handleTrackEnded);
      }
      trackEndedCleanupRef.current = () => {
        for (const track of audioTracks) {
          track.removeEventListener('ended', handleTrackEnded);
        }
      };

      return { stream, permissionDenied: false };
    },
    [stopAllAudioPipeline, syncStatus]
  );

  const persistDirectLiveTurn = useCallback(
    async (userText: string, assistantText: string, emotionOverride?: string) => {
      const cleanUser = sanitizeUserMessage(userText);
      const cleanAssistant = assistantText.trim().slice(0, 4000);
      if (!cleanUser.valid && !cleanAssistant) return;

      const nowTurn = Date.now();
      let activeLang = lockedLanguageRef.current;

      if (cleanUser.valid) {
        lastLiveUserTranscriptRef.current = cleanUser.cleanText;
        const heuristic = inferDominantLanguageWithConfidence(cleanUser.cleanText);
        const resolvedLang = resolveNextConversationLanguage({
          currentLanguage: activeLang,
          userText: cleanUser.cleanText,
          modelDetectedLanguage: heuristic.language,
        });
        if (activeLang && resolvedLang.shouldIgnoreForeignSpeech && !cleanAssistant) {
          return;
        }
        if (resolvedLang.language && resolvedLang.didSwitch) {
          activeLang = resolvedLang.language;
          lockedLanguageRef.current = activeLang;
          setLockedLanguage(activeLang);
          speechSyncRef.current.setLanguage(activeLang);
          hasGreetedRef.current = true;
          if (
            isDirectLiveWsRef.current &&
            wsRef.current &&
            wsRef.current.readyState === WebSocket.OPEN
          ) {
            try {
              wsRef.current.send(
                JSON.stringify({
                  clientContent: {
                    turns: [
                      {
                        role: 'user',
                        parts: [
                          {
                            text: `[SYSTEM LANGUAGE LOCK: The active conversation language is strictly ${activeLang}. Always respond natively in ${activeLang}. Ignore any background or other-language speech unless the user explicitly commands changing languages.]`,
                          },
                        ],
                      },
                    ],
                    turnComplete: false,
                  },
                })
              );
            } catch {
              // ignore silent context sync failures
            }
          }
        }
        if (memoryEnabledRef.current) {
          const lastAssistantMsg =
            [...historyRef.current].reverse().find((m) => m.role === 'assistant')?.content ?? null;
          const extractedFacts = [
            extractUserNameFact(cleanUser.cleanText, lastAssistantMsg),
            extractExplicitRememberFact(cleanUser.cleanText),
          ].filter((f): f is string => Boolean(f));
          if (extractedFacts.length > 0) {
            setMemories((prev) => {
              const existingLower = new Set(prev.map((m) => m.fact.trim().toLowerCase()));
              const additions: MemoryFact[] = [];
              extractedFacts.forEach((fact, idx) => {
                if (!existingLower.has(fact.toLowerCase())) {
                  existingLower.add(fact.toLowerCase());
                  additions.push({ id: nowTurn + 10 + idx, fact, createdAt: nowTurn });
                }
              });
              if (additions.length === 0) return prev;
              const next = [...additions, ...prev].slice(0, 100);
              memoriesRef.current = next;
              return next;
            });
          }
        }
      }

      const appended: HistoryMessage[] = [];
      if (cleanUser.valid) {
        appended.push({
          id: nowTurn,
          role: 'user',
          content: cleanUser.cleanText,
          language: activeLang,
          emotion: inferEmotionFromText(cleanUser.cleanText, 'user').id,
          createdAt: nowTurn,
        });
      }
      if (cleanAssistant) {
        const resolvedEmotion = emotionOverride
          ? getEmotionSpec(emotionOverride).id
          : inferEmotionFromText(cleanAssistant, 'assistant').id;
        appended.push({
          id: nowTurn + 1,
          role: 'assistant',
          content: cleanAssistant,
          language: activeLang,
          emotion: resolvedEmotion,
          createdAt: nowTurn + 1,
        });
      }

      if (appended.length > 0) {
        setHistory((prev) => {
          const next = [...prev, ...appended].slice(-500);
          historyRef.current = next;
          return next;
        });
      }
    },
    []
  );

  // Continuous single-stream MediaRecorder + VAD fallback loop (uses already-open micStreamRef; zero SpeechRecognition)
  const startFallbackVoiceLoop = useCallback(
    async (initialStream: MediaStream | null, sessionSeq: number) => {
      if (!isActiveRef.current || voiceSessionSeqRef.current !== sessionSeq) return;
      isDirectLiveWsRef.current = false;
      usingFallbackRef.current = true;
      setVoiceInitPhase('fallback_active');
      dispatchVoiceEvent({
        type: 'START_SESSION',
        totalSecondsRemaining: balanceRef.current.totalSecondsRemaining,
      });

      const stream = hasLiveMicStream(initialStream)
        ? initialStream
        : hasLiveMicStream(micStreamRef.current)
          ? micStreamRef.current
          : null;
      if (!stream) {
        stopAllAudioPipeline({ skipServerStop: !activeServerSessionStartedRef.current });
        return;
      }
      setMicTracksEnabled(true);

      if (!hasGreetedRef.current && Boolean(lockedLanguageRef.current)) {
        applyEmotionState('warmwelcome');
        hasGreetedRef.current = true;
        try {
          await runTurnRequest({ fromVoiceSession: true });
        } catch {
          // Keep microphone listening continuously even if initial greeting request fails
        }
      } else {
        applyEmotionState('activelistening');
      }

      if (
        !isActiveRef.current ||
        voiceSessionSeqRef.current !== sessionSeq ||
        balanceRef.current.totalSecondsRemaining <= 0
      ) {
        return;
      }
      syncStatus('listening');
      silenceTrackerRef.current.onVoiceActivity();
      setMicTracksEnabled(true);

      let ctx: AudioContext;
      try {
        ctx =
          audioCtxRef.current && audioCtxRef.current.state !== 'closed'
            ? audioCtxRef.current
            : createAudioContext();
        audioCtxRef.current = ctx;
        if (ctx.state === 'suspended') {
          try {
            await ctx.resume();
          } catch {
            // ignore resume errors
          }
        }
      } catch {
        stopAllAudioPipeline({ skipServerStop: !activeServerSessionStartedRef.current });
        return;
      }
      if (!isActiveRef.current || voiceSessionSeqRef.current !== sessionSeq) return;

      releaseAudioNodes();

      let source: MediaStreamAudioSourceNode;
      let analyser: AnalyserNode;
      let zeroGain: GainNode;
      try {
        source = ctx.createMediaStreamSource(stream);
        analyser = ctx.createAnalyser();
        analyser.fftSize = 1024;
        zeroGain = ctx.createGain();
        zeroGain.gain.value = 0;

        source.connect(analyser);
        analyser.connect(zeroGain);
        zeroGain.connect(ctx.destination);
      } catch {
        stopAllAudioPipeline({ skipServerStop: !activeServerSessionStartedRef.current });
        return;
      }

      mediaSourceRef.current = source;
      analyserRef.current = analyser;
      zeroGainRef.current = zeroGain;
      setAudioNodesStatus(
        formatConnectedAudioNodes({
          source,
          analyser,
          processor: null,
          zeroGain,
        })
      );

      const dataArr = new Float32Array(analyser.fftSize);

      const startPcmWavFallbackLoop = () => {
        if (
          !isActiveRef.current ||
          voiceSessionSeqRef.current !== sessionSeq ||
          balanceRef.current.totalSecondsRemaining <= 0
        ) {
          return;
        }
        try {
          const processor = ctx.createScriptProcessor(4096, 1, 1);
          processorRef.current = processor;
          analyser.connect(processor);
          processor.connect(zeroGain);
          setAudioNodesStatus(
            formatConnectedAudioNodes({
              source,
              analyser,
              processor,
              zeroGain,
            })
          );

          const preRollFrames: Float32Array[] = [];
          let capturedFrames: Float32Array[] = [];
          let isRecordingSpeech = false;
          let speechStartedAt = 0;
          let silenceStartedAt = 0;

          const submitCapturedSpeech = async (frames: Float32Array[]) => {
            if (
              frames.length === 0 ||
              inFlightFallbackTurnRef.current ||
              !isActiveRef.current ||
              voiceSessionSeqRef.current !== sessionSeq
            ) {
              return;
            }
            const totalSamples = frames.reduce((acc, f) => acc + f.length, 0);
            if (totalSamples < Math.floor((ctx.sampleRate || 16000) * 0.25)) {
              if (statusRef.current === 'thinking') {
                syncStatus('listening');
              }
              return;
            }
            const merged = new Float32Array(totalSamples);
            let offset = 0;
            for (const f of frames) {
              merged.set(f, offset);
              offset += f.length;
            }
            const pcm16k = downsampleTo16k(merged, ctx.sampleRate || 16000);
            const wavBase64 = encodePcm16ToWavBase64(pcm16k, 16000);

            syncStatus('thinking');
            inFlightFallbackTurnRef.current = true;
            setMicTracksEnabled(false);
            try {
              await runTurnRequest({
                audioBase64: wavBase64,
                audioMimeType: 'audio/wav',
                fromVoiceSession: true,
              });
            } catch {
              // Keep microphone listening cleanly even if a turn fails
            } finally {
              inFlightFallbackTurnRef.current = false;
              if (isActiveRef.current && voiceSessionSeqRef.current === sessionSeq) {
                setMicTracksEnabled(true);
              }
            }
            if (
              isActiveRef.current &&
              voiceSessionSeqRef.current === sessionSeq &&
              balanceRef.current.totalSecondsRemaining > 0
            ) {
              silenceTrackerRef.current.onVoiceActivity();
              syncStatus('listening');
            }
          };

          processor.onaudioprocess = (event) => {
            if (
              !isActiveRef.current ||
              voiceSessionSeqRef.current !== sessionSeq ||
              balanceRef.current.totalSecondsRemaining <= 0
            ) {
              return;
            }
            if (ctx.state === 'suspended') {
              void ctx.resume().catch(() => {});
            }
            if (statusRef.current !== 'listening' || inFlightFallbackTurnRef.current) {
              isRecordingSpeech = false;
              silenceStartedAt = 0;
              capturedFrames = [];
              preRollFrames.length = 0;
              return;
            }

            const raw = event.inputBuffer.getChannelData(0);
            const frameCopy = new Float32Array(raw);
            const rms = computeRmsLevel(frameCopy);
            setAudioLevel(rms);

            const now = Date.now();
            const silenceEval = silenceTrackerRef.current.evaluateSample({
              status: statusRef.current,
              rms,
              nowMs: now,
              timeoutMs: SILENCE_AUTO_STOP_MS,
            });
            if (silenceEval.shouldStop) {
              capturedFrames = [];
              stopAllAudioPipeline();
              return;
            }

            if (rms > 0.015) {
              if (!isRecordingSpeech) {
                isRecordingSpeech = true;
                speechStartedAt = now;
                capturedFrames = [...preRollFrames, frameCopy];
                preRollFrames.length = 0;
              } else {
                capturedFrames.push(frameCopy);
              }
              silenceStartedAt = 0;
              if (now - speechStartedAt > 14000) {
                const batch = capturedFrames;
                capturedFrames = [];
                isRecordingSpeech = false;
                silenceStartedAt = 0;
                void submitCapturedSpeech(batch);
              }
            } else if (isRecordingSpeech) {
              capturedFrames.push(frameCopy);
              if (silenceStartedAt === 0) {
                silenceStartedAt = now;
              } else if (now - silenceStartedAt > 850) {
                const batch = capturedFrames;
                capturedFrames = [];
                isRecordingSpeech = false;
                silenceStartedAt = 0;
                void submitCapturedSpeech(batch);
              }
            } else {
              preRollFrames.push(frameCopy);
              if (preRollFrames.length > 2) {
                preRollFrames.shift();
              }
            }
          };
        } catch {
          stopAllAudioPipeline({ skipServerStop: !activeServerSessionStartedRef.current });
        }
      };

      const startMediaRecorderLoop = () => {
        if (
          !isActiveRef.current ||
          voiceSessionSeqRef.current !== sessionSeq ||
          balanceRef.current.totalSecondsRemaining <= 0
        ) {
          return;
        }
        if (typeof MediaRecorder === 'undefined') {
          startPcmWavFallbackLoop();
          return;
        }

        const preferredMimeType =
          MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
            ? 'audio/webm;codecs=opus'
            : MediaRecorder.isTypeSupported('audio/mp4')
              ? 'audio/mp4'
              : MediaRecorder.isTypeSupported('audio/webm')
                ? 'audio/webm'
                : '';

        let isRecordingSpeech = false;
        let speechStartedAt = 0;
        let silenceStartedAt = 0;

        const recordNextUtterance = () => {
          if (
            !isActiveRef.current ||
            voiceSessionSeqRef.current !== sessionSeq ||
            balanceRef.current.totalSecondsRemaining <= 0 ||
            !hasLiveMicStream(stream)
          ) {
            return;
          }
          setMicTracksEnabled(true);
          let recorder: MediaRecorder;
          try {
            recorder = preferredMimeType
              ? new MediaRecorder(stream, { mimeType: preferredMimeType })
              : new MediaRecorder(stream);
          } catch {
            try {
              recorder = new MediaRecorder(stream);
            } catch {
              startPcmWavFallbackLoop();
              return;
            }
          }
          const effectiveMimeType = (recorder.mimeType || preferredMimeType || 'audio/webm').split(
            ';'
          )[0];

          mediaRecorderRef.current = recorder;
          fallbackChunksRef.current = [];
          isRecordingSpeech = false;
          speechStartedAt = 0;
          silenceStartedAt = 0;
          let discardSilentRoll = false;
          let listeningStartedAt = Date.now();

          recorder.ondataavailable = (ev) => {
            if (ev.data.size > 0) fallbackChunksRef.current.push(ev.data);
          };

          recorder.onstop = async () => {
            if (!isActiveRef.current || voiceSessionSeqRef.current !== sessionSeq) {
              fallbackChunksRef.current = [];
              return;
            }
            if (fallbackChunksRef.current.length === 0) {
              fallbackTimerRef.current = window.setTimeout(() => {
                fallbackTimerRef.current = null;
                recordNextUtterance();
              }, 160);
              return;
            }
            if (discardSilentRoll) {
              fallbackChunksRef.current = [];
              recordNextUtterance();
              return;
            }
            const resolvedMimeType = (recorder.mimeType || effectiveMimeType || 'audio/webm').split(
              ';'
            )[0];
            const blob = new Blob(fallbackChunksRef.current, { type: resolvedMimeType });
            fallbackChunksRef.current = [];
            if (blob.size < 900 || inFlightFallbackTurnRef.current) {
              if (statusRef.current === 'thinking') {
                syncStatus('listening');
              }
              recordNextUtterance();
              return;
            }
            syncStatus('thinking');
            inFlightFallbackTurnRef.current = true;
            // Mute capture track while AI thinks/speaks WITHOUT closing or recreating MediaStream
            setMicTracksEnabled(false);
            try {
              const b64 = await blobToBase64(blob);
              await runTurnRequest({
                audioBase64: b64,
                audioMimeType: resolvedMimeType,
                fromVoiceSession: true,
              });
            } catch {
              // Never stop microphone on transient AI/request failures; continue continuous dialogue
            } finally {
              inFlightFallbackTurnRef.current = false;
              if (isActiveRef.current && voiceSessionSeqRef.current === sessionSeq) {
                setMicTracksEnabled(true);
              }
            }
            if (
              isActiveRef.current &&
              voiceSessionSeqRef.current === sessionSeq &&
              balanceRef.current.totalSecondsRemaining > 0
            ) {
              silenceTrackerRef.current.onVoiceActivity();
              syncStatus('listening');
              recordNextUtterance();
            }
          };

          recorder.onerror = () => {
            if (!isActiveRef.current || voiceSessionSeqRef.current !== sessionSeq) return;
            fallbackChunksRef.current = [];
            if (fallbackTimerRef.current !== null) {
              window.clearTimeout(fallbackTimerRef.current);
              fallbackTimerRef.current = null;
            }
            fallbackTimerRef.current = window.setTimeout(() => {
              fallbackTimerRef.current = null;
              recordNextUtterance();
            }, 250);
          };

          try {
            recorder.start(250);
          } catch {
            try {
              recorder.start();
            } catch {
              startPcmWavFallbackLoop();
              return;
            }
          }

          const pollVad = () => {
            if (
              !isActiveRef.current ||
              voiceSessionSeqRef.current !== sessionSeq ||
              recorder.state !== 'recording'
            ) {
              return;
            }

            if (ctx.state === 'suspended') {
              void ctx.resume().catch(() => {});
            }

            // Pause capture evaluation while NOVA is thinking or speaking
            if (statusRef.current !== 'listening') {
              isRecordingSpeech = false;
              silenceStartedAt = 0;
              listeningStartedAt = Date.now();
              fallbackTimerRef.current = window.setTimeout(pollVad, 120);
              return;
            }

            analyser.getFloatTimeDomainData(dataArr);
            const rms = computeRmsLevel(dataArr);
            setAudioLevel(rms);

            const now = Date.now();
            const silenceEval = silenceTrackerRef.current.evaluateSample({
              status: statusRef.current,
              rms,
              nowMs: now,
              timeoutMs: SILENCE_AUTO_STOP_MS,
            });
            if (silenceEval.shouldStop) {
              discardSilentRoll = true;
              stopAllAudioPipeline();
              return;
            }

            if (rms > 0.015) {
              if (!isRecordingSpeech) {
                isRecordingSpeech = true;
                speechStartedAt = now;
              }
              silenceStartedAt = 0;
              if (now - speechStartedAt > 14000) {
                isRecordingSpeech = false;
                silenceStartedAt = 0;
                recorder.stop();
                return;
              }
            } else if (isRecordingSpeech) {
              if (silenceStartedAt === 0) {
                silenceStartedAt = now;
              } else if (now - silenceStartedAt > 850) {
                isRecordingSpeech = false;
                silenceStartedAt = 0;
                syncStatus('thinking');
                recorder.stop();
                return;
              }
            } else if (now - listeningStartedAt > 12000) {
              discardSilentRoll = true;
              recorder.stop();
              return;
            }
            fallbackTimerRef.current = window.setTimeout(pollVad, 120);
          };

          pollVad();
        };

        recordNextUtterance();
      };

      startMediaRecorderLoop();
    },
    [
      applyEmotionState,
      dispatchVoiceEvent,
      releaseAudioNodes,
      runTurnRequest,
      setMicTracksEnabled,
      stopAllAudioPipeline,
      syncStatus,
    ]
  );

  const startVoiceConversation = useCallback(async () => {
    dismissMicToast();
    if (!canActivateMicrophone(balanceRef.current)) {
      stopAllAudioPipeline({ skipServerStop: true });
      syncStatus('idle');
      setAutoCheckoutPackageId(null);
      setStarsModalOpen(true);
      return;
    }

    const hasGetUserMedia =
      typeof navigator !== 'undefined' &&
      Boolean(navigator.mediaDevices) &&
      typeof navigator.mediaDevices.getUserMedia === 'function';

    if (!hasGetUserMedia && !hasLiveMicStream(micStreamRef.current)) {
      stopAllAudioPipeline({ skipServerStop: true });
      syncStatus('idle');
      return;
    }

    // Tear down any lingering WS / AudioNodes / MediaRecorder WITHOUT closing live micStreamRef
    if (liveReadyTimeoutRef.current !== null) {
      window.clearTimeout(liveReadyTimeoutRef.current);
      liveReadyTimeoutRef.current = null;
    }
    if (fallbackTimerRef.current !== null) {
      window.clearTimeout(fallbackTimerRef.current);
      fallbackTimerRef.current = null;
    }
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      try {
        mediaRecorderRef.current.stop();
      } catch {
        // ignore
      }
    }
    mediaRecorderRef.current = null;
    fallbackChunksRef.current = [];
    if (wsRef.current) {
      const staleWs = wsRef.current;
      wsRef.current = null;
      staleWs.onopen = null;
      staleWs.onmessage = null;
      staleWs.onerror = null;
      staleWs.onclose = null;
      try {
        staleWs.close();
      } catch {
        // ignore
      }
    }
    releaseAudioNodes();

    const mySeq = ++voiceSessionSeqRef.current;
    hasFlushedUnloadRef.current = false;
    callElapsedSecondsRef.current = 0;
    activeServerSessionStartedRef.current = false;
    isActiveRef.current = true;
    usingFallbackRef.current = false;
    isDirectLiveWsRef.current = false;
    foreignTurnBlockedRef.current = false;
    directLiveTranscriptRef.current = { userText: '', assistantText: '' };
    lastLiveUserTranscriptRef.current = '';
    silenceTrackerRef.current.reset();
    syncStatus('connecting');
    setVoiceInitPhase('requesting_mic');
    applyEmotionState('warmwelcome');

    // Unlock audio contexts synchronously within user gesture tap (does NOT prompt mic)
    playerRef.current?.unlock();
    if (!audioCtxRef.current || audioCtxRef.current.state === 'closed') {
      try {
        audioCtxRef.current = createAudioContext();
      } catch {
        audioCtxRef.current = null;
      }
    }
    if (audioCtxRef.current) {
      try {
        if (audioCtxRef.current.state !== 'running') {
          void audioCtxRef.current.resume();
        }
        const silentBuf = audioCtxRef.current.createBuffer(
          1,
          1,
          audioCtxRef.current.sampleRate || 16000
        );
        const silentSrc = audioCtxRef.current.createBufferSource();
        silentSrc.buffer = silentBuf;
        silentSrc.connect(audioCtxRef.current.destination);
        silentSrc.start(0);
      } catch {
        // ignore audio unlock edge cases
      }
    }

    // Acquire singleton MediaStream ONCE per session (or reuse live micStreamRef)
    const micResult = await acquireOrReuseMicStream(mySeq);
    if (!micResult.stream) {
      if (voiceSessionSeqRef.current === mySeq) {
        stopAllAudioPipeline({ skipServerStop: true });
        if (micResult.permissionDenied) {
          showMicPermissionToast(
            'Microphone access denied. Tap ⋮ at the top right to allow microphone access, then try again.'
          );
        }
      }
      return;
    }
    const stream = micResult.stream;

    // Immediately enter active call & tick countdown timer once mic access is granted
    silenceTrackerRef.current.onVoiceActivity();
    syncStatus('listening');

    // Ensure initial /api/session handshake completed if user tapped Mic immediately on load
    if (!identityRef.current.sessionToken && !identityRef.current.tgInitData && sessionReadyPromiseRef.current) {
      setVoiceInitPhase('authenticating');
      await sessionReadyPromiseRef.current;
      if (!isActiveRef.current || voiceSessionSeqRef.current !== mySeq) {
        return;
      }
    }

    setVoiceInitPhase('connecting_ws');
    const { userId, telegramUserId, tgInitData, sessionToken, tzOffsetMinutes } =
      identityRef.current;

    type LiveTokenPayload = {
      ok?: boolean;
      code?: string;
      fallbackRequired?: boolean;
      token?: string;
      wsUrl?: string;
      wsFallbackUrl?: string;
      model?: string;
      voiceName?: string;
      thinkingLevel?: string;
      systemInstruction?: string;
      lockedLanguage?: string | null;
      emotion?: { id: string };
      personalityArchetype?: string;
      personalityTraits?: PersonalityTraits;
      adaptedStyle?: string;
      balance?: BalanceState;
      activeSessionStartTimestamp?: number | null;
    };

    let tokenData: LiveTokenPayload | null = null;
    let liveTokenHttpOk = false;

    try {
      const tokenRes = await fetch('/api/live-token', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(sessionToken ? { 'x-nova-session': sessionToken } : {}),
        },
        signal: AbortSignal.timeout(5000),
        body: JSON.stringify({
          userId,
          telegram_user_id: telegramUserId,
          tgInitData,
          tzOffsetMinutes,
          startSession: true,
          hintLanguage: lockedLanguageRef.current || undefined,
        }),
      });
      if (tokenRes.status === 402) {
        const errBody = (await tokenRes.json().catch(() => ({}))) as { balance?: BalanceState };
        if (errBody?.balance) setBalance(errBody.balance);
        stopAllAudioPipeline();
        setAutoCheckoutPackageId(null);
        setStarsModalOpen(true);
        return;
      }
      if (tokenRes.ok) {
        liveTokenHttpOk = true;
        tokenData = (await tokenRes.json().catch(() => null)) as LiveTokenPayload | null;
        if (tokenData) {
          activeServerSessionStartedRef.current = true;
        }
      }
    } catch {
      tokenData = null;
    }

    // If /api/live-token failed at network/HTTP level before Write #1 ran, record Write #1 via /api/user-state { sessionAction: 'start' }
    if (!liveTokenHttpOk && isActiveRef.current && voiceSessionSeqRef.current === mySeq) {
      try {
        const startRes = await fetch('/api/user-state', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(sessionToken ? { 'x-nova-session': sessionToken } : {}),
          },
          signal: AbortSignal.timeout(4000),
          body: JSON.stringify({
            userId,
            telegram_user_id: telegramUserId,
            tgInitData,
            tzOffsetMinutes,
            sessionAction: 'start',
          }),
        });
        if (startRes.status === 402) {
          const errBody = (await startRes.json().catch(() => ({}))) as { balance?: BalanceState };
          if (errBody?.balance) setBalance(errBody.balance);
          stopAllAudioPipeline();
          setAutoCheckoutPackageId(null);
          setStarsModalOpen(true);
          return;
        }
        if (startRes.ok) {
          const startJson = (await startRes.json().catch(() => null)) as {
            balance?: BalanceState;
          } | null;
          activeServerSessionStartedRef.current = true;
          if (startJson?.balance) {
            setBalance((prev) => {
              const next = mergeMonotonicOrCreditedBalance(prev, startJson.balance!);
              balanceRef.current = next;
              return next;
            });
          }
        }
      } catch {
        // Proceed cleanly even offline; local timer still runs
      }
    }

    if (!isActiveRef.current || voiceSessionSeqRef.current !== mySeq) {
      if (activeServerSessionStartedRef.current) {
        activeServerSessionStartedRef.current = false;
        dispatchUserStateFlush({
          payload: {
            userId,
            telegramUserId,
            tgInitData,
            sessionToken,
            tzOffsetMinutes,
            remainingSeconds: balanceRef.current.totalSecondsRemaining,
            elapsedSeconds: 0,
            sessionAction: 'stop',
            history: historyRef.current,
          },
          preferBeacon: false,
        });
      }
      return;
    }

    if (
      !tokenData ||
      !tokenData.ok ||
      !tokenData.token ||
      !tokenData.wsUrl ||
      tokenData.fallbackRequired
    ) {
      if (tokenData?.balance) {
        const serverBal = tokenData.balance;
        setBalance((prev) => {
          const next = mergeMonotonicOrCreditedBalance(prev, serverBal);
          balanceRef.current = next;
          return next;
        });
      }
      void startFallbackVoiceLoop(stream, mySeq);
      return;
    }

    if (tokenData.balance) {
      const serverBal = tokenData.balance;
      setBalance((prev) => {
        const next = mergeMonotonicOrCreditedBalance(prev, serverBal);
        balanceRef.current = next;
        return next;
      });
    }
    if (tokenData.emotion?.id) applyEmotionState(tokenData.emotion.id);
    if (tokenData.lockedLanguage) {
      lockedLanguageRef.current = tokenData.lockedLanguage;
      setLockedLanguage(tokenData.lockedLanguage);
      speechSyncRef.current.setLanguage(tokenData.lockedLanguage);
      hasGreetedRef.current = true;
    }
    if (tokenData.personalityArchetype) {
      const normalized = normalizePersonalityArchetype(tokenData.personalityArchetype);
      personalityArchetypeRef.current = normalized;
      setPersonalityArchetype(normalized);
    }
    if (tokenData.personalityTraits) {
      setPersonalityTraits(tokenData.personalityTraits);
    }
    if (tokenData.adaptedStyle) {
      setAdaptedStyle(tokenData.adaptedStyle);
    }

    let fellBack = false;

    const triggerFallback = () => {
      if (liveReadyTimeoutRef.current !== null) {
        window.clearTimeout(liveReadyTimeoutRef.current);
        liveReadyTimeoutRef.current = null;
      }
      if (fellBack || !isActiveRef.current || voiceSessionSeqRef.current !== mySeq) {
        return;
      }
      fellBack = true;
      isDirectLiveWsRef.current = false;
      const pending = directLiveTranscriptRef.current;
      directLiveTranscriptRef.current = { userText: '', assistantText: '' };
      if (pending.userText.trim() || pending.assistantText.trim()) {
        void persistDirectLiveTurn(pending.userText, pending.assistantText);
      }
      if (wsRef.current) {
        const oldWs = wsRef.current;
        wsRef.current = null;
        oldWs.onopen = null;
        oldWs.onmessage = null;
        oldWs.onerror = null;
        oldWs.onclose = null;
        try {
          oldWs.close();
        } catch {
          // ignore
        }
      }
      releaseAudioNodes();
      void startFallbackVoiceLoop(stream, mySeq);
    };

    const startMicPcmStreaming = async (ws: WebSocket) => {
      if (!isActiveRef.current || voiceSessionSeqRef.current !== mySeq) return;
      setVoiceInitPhase('starting_audio_nodes');
      const inputCtx =
        audioCtxRef.current && audioCtxRef.current.state !== 'closed'
          ? audioCtxRef.current
          : createAudioContext();
      audioCtxRef.current = inputCtx;
      if (inputCtx.state !== 'running') {
        try {
          await inputCtx.resume();
        } catch {
          // ignore resume failure
        }
      }
      inputCtx.onstatechange = () => {
        if (
          isActiveRef.current &&
          voiceSessionSeqRef.current === mySeq &&
          inputCtx.state !== 'running' &&
          inputCtx.state !== 'closed'
        ) {
          void inputCtx.resume().catch(() => {});
        }
      };
      if (!isActiveRef.current || voiceSessionSeqRef.current !== mySeq) return;

      releaseAudioNodes();

      const source = inputCtx.createMediaStreamSource(stream);
      const analyser = inputCtx.createAnalyser();
      analyser.fftSize = 1024;
      const processor = inputCtx.createScriptProcessor(4096, 1, 1);
      const zeroGain = inputCtx.createGain();
      zeroGain.gain.value = 0;

      mediaSourceRef.current = source;
      analyserRef.current = analyser;
      processorRef.current = processor;
      zeroGainRef.current = zeroGain;

      source.connect(analyser);
      analyser.connect(processor);
      processor.connect(zeroGain);
      zeroGain.connect(inputCtx.destination);

      setAudioNodesStatus(
        formatConnectedAudioNodes({
          source,
          analyser,
          processor,
          zeroGain,
        })
      );

      const startedAt = Date.now();
      let processedFrameCount = 0;

      processor.onaudioprocess = (event) => {
        if (
          !isActiveRef.current ||
          voiceSessionSeqRef.current !== mySeq ||
          ws.readyState !== WebSocket.OPEN
        ) {
          return;
        }
        processedFrameCount += 1;
        if (processedFrameCount === 1) {
          setVoiceInitPhase('streaming');
          syncStatus((prev) => (prev === 'connecting' ? 'listening' : prev));
        }
        const raw = event.inputBuffer.getChannelData(0);
        const rms = computeRmsLevel(raw);
        if (statusRef.current === 'listening') {
          setAudioLevel(rms);
          const silenceEval = silenceTrackerRef.current.evaluateSample({
            status: statusRef.current,
            rms,
            nowMs: Date.now(),
            timeoutMs: SILENCE_AUTO_STOP_MS,
          });
          if (silenceEval.shouldStop) {
            stopAllAudioPipeline();
            return;
          }
        } else {
          silenceTrackerRef.current.reset();
        }
        if (ws.bufferedAmount > 512 * 1024) return;
        const pcm16k = downsampleTo16k(raw, inputCtx.sampleRate);
        if (pcm16k.length === 0) return;
        const base64 = float32ToPcm16Base64(pcm16k);
        ws.send(
          JSON.stringify({
            realtimeInput: {
              audio: {
                mimeType: 'audio/pcm;rate=16000',
                data: base64,
              },
            },
          })
        );
      };

      audioWatchdogTimerRef.current = window.setTimeout(() => {
        audioWatchdogTimerRef.current = null;
        if (!isActiveRef.current || voiceSessionSeqRef.current !== mySeq) return;
        const health = evaluateAudioGraphHealth({
          contextState: inputCtx.state,
          nodes: {
            source: mediaSourceRef.current,
            analyser: analyserRef.current,
            processor: processorRef.current,
            zeroGain: zeroGainRef.current,
          },
          requireProcessor: true,
          elapsedSinceStartMs: Date.now() - startedAt,
          frameCount: processedFrameCount,
          stallTimeoutMs: 3200,
        });
        if (!health.ok) {
          triggerFallback();
        } else {
          setVoiceInitPhase('streaming');
          syncStatus((prev) => (prev === 'connecting' ? 'listening' : prev));
        }
      }, 3400);
    };

    const connectDirectGeminiLive = (targetWsUrl: string, canRetryFallbackUrl: boolean) => {
      if (!isActiveRef.current || voiceSessionSeqRef.current !== mySeq || fellBack) return;
      isDirectLiveWsRef.current = true;
      let setupCompleted = false;
      let messageQueue: Promise<void> = Promise.resolve();

      const ws = new WebSocket(targetWsUrl);
      wsRef.current = ws;

      if (liveReadyTimeoutRef.current !== null) {
        window.clearTimeout(liveReadyTimeoutRef.current);
      }
      liveReadyTimeoutRef.current = window.setTimeout(() => {
        liveReadyTimeoutRef.current = null;
        if (
          !setupCompleted &&
          isActiveRef.current &&
          voiceSessionSeqRef.current === mySeq &&
          !fellBack
        ) {
          if (canRetryFallbackUrl && tokenData?.wsFallbackUrl) {
            ws.onopen = null;
            ws.onmessage = null;
            ws.onerror = null;
            ws.onclose = null;
            try {
              ws.close();
            } catch {
              // ignore
            }
            connectDirectGeminiLive(tokenData.wsFallbackUrl, false);
          } else {
            triggerFallback();
          }
        }
      }, 4000);

      ws.onopen = () => {
        if (!isActiveRef.current || voiceSessionSeqRef.current !== mySeq || wsRef.current !== ws) {
          return;
        }
        ws.send(
          JSON.stringify({
            setup: {
              model: tokenData?.model || 'models/gemini-4-live',
              generationConfig: {
                responseModalities: ['AUDIO'],
                speechConfig: {
                  voiceConfig: {
                    prebuiltVoiceConfig: {
                      voiceName: tokenData?.voiceName || 'Aoede',
                    },
                  },
                },
                thinkingConfig: {
                  thinkingLevel: tokenData?.thinkingLevel || 'MINIMAL',
                },
              },
              systemInstruction: {
                parts: [{ text: tokenData?.systemInstruction || '' }],
              },
              tools: [
                {
                  functionDeclarations: [
                    {
                      name: 'set_emotion',
                      description:
                        'Switch NOVA full-screen emotional video expression to match the current conversational emotion.',
                      parameters: {
                        type: 'OBJECT',
                        properties: {
                          emotionId: {
                            type: 'STRING',
                            description: `One emotion ID from: ${NOVA_EMOTION_CATALOG.map((e) => e.id).join(', ')}`,
                          },
                        },
                        required: ['emotionId'],
                      },
                    },
                    {
                      name: 'switch_language',
                      description:
                        'Lock the first spoken world language detected, or switch strictly ONLY when the user explicitly commands changing languages.',
                      parameters: {
                        type: 'OBJECT',
                        properties: {
                          languageCode: {
                            type: 'STRING',
                            description:
                              'BCP-47 language tag such as en-US, ru-RU, uz-UZ, tr-TR, ar-SA, es-ES.',
                          },
                        },
                        required: ['languageCode'],
                      },
                    },
                  ],
                },
              ],
              inputAudioTranscription: {},
              outputAudioTranscription: {},
              contextWindowCompression: {
                slidingWindow: {},
              },
            },
          })
        );
      };

      const processLiveMessage = async (rawPayload: unknown) => {
        if (!isActiveRef.current || voiceSessionSeqRef.current !== mySeq || wsRef.current !== ws) {
          return;
        }
        const textData =
          typeof rawPayload === 'string'
            ? rawPayload
            : rawPayload instanceof Blob
              ? await rawPayload.text()
              : rawPayload instanceof ArrayBuffer
                ? new TextDecoder().decode(rawPayload)
                : '';
        if (!textData) return;

        let msg: Record<string, any>;
        try {
          msg = JSON.parse(textData) as Record<string, any>;
        } catch {
          return;
        }

        if (msg.setupComplete) {
          setupCompleted = true;
          if (liveReadyTimeoutRef.current !== null) {
            window.clearTimeout(liveReadyTimeoutRef.current);
            liveReadyTimeoutRef.current = null;
          }
          void startMicPcmStreaming(ws).catch(() => {
            triggerFallback();
          });
          return;
        }

        const toolCalls = Array.isArray(msg.toolCall?.functionCalls)
          ? (msg.toolCall.functionCalls as Array<{ id?: string; name?: string; args?: Record<string, unknown> }>)
          : [];
        if (toolCalls.length > 0 && ws.readyState === WebSocket.OPEN) {
          const functionResponses: Array<Record<string, unknown>> = [];
          for (const call of toolCalls) {
            if (call.name === 'set_emotion') {
              const requestedEmotion =
                typeof call.args?.emotionId === 'string' ? call.args.emotionId : 'friendlysmile';
              const spec = getEmotionSpec(requestedEmotion);
              applyEmotionState(spec.id);
              functionResponses.push({
                id: call.id,
                name: call.name,
                response: { status: 'ok', activeEmotion: spec.id },
              });
            } else if (call.name === 'switch_language') {
              const rawCode =
                typeof call.args?.languageCode === 'string' ? call.args.languageCode : '';
              const normalizedArg = normalizeToBcp47(rawCode);
              const validationText =
                directLiveTranscriptRef.current.userText.trim() ||
                lastLiveUserTranscriptRef.current;
              const hasExplicitCmd = validationText
                ? hasExplicitLanguageSwitchIntent(validationText)
                : false;
              const allowInitialLock =
                !lockedLanguageRef.current && Boolean(normalizedArg);
              const resolved = resolveNextConversationLanguage({
                currentLanguage: lockedLanguageRef.current,
                userText: validationText,
                modelDetectedLanguage: allowInitialLock ? normalizedArg : null,
                modelExplicitSwitchLanguage:
                  allowInitialLock || (Boolean(lockedLanguageRef.current) && hasExplicitCmd)
                    ? normalizedArg
                    : null,
                allowModelSwitchWithoutRegex: Boolean(allowInitialLock || hasExplicitCmd),
              });
              if (resolved.language && resolved.didSwitch) {
                lockedLanguageRef.current = resolved.language;
                setLockedLanguage(resolved.language);
                speechSyncRef.current.setLanguage(resolved.language);
                hasGreetedRef.current = true;
              }
              const activeNow = lockedLanguageRef.current || normalizedArg || 'en-US';
              functionResponses.push({
                id: call.id,
                name: call.name,
                response: {
                  status:
                    lockedLanguageRef.current &&
                    !resolved.didSwitch &&
                    normalizedArg !== lockedLanguageRef.current
                      ? 'locked'
                      : 'ok',
                  activeLanguage: activeNow,
                  rule: `Speak STRICTLY in ${activeNow}. Ignore background speech in other languages; switch STRICTLY ONLY if the user explicitly commands changing languages.`,
                },
              });
            }
          }
          if (functionResponses.length > 0) {
            ws.send(JSON.stringify({ toolResponse: { functionResponses } }));
          }
        }

        const sc = msg.serverContent as Record<string, any> | undefined;
        if (!sc) return;

        if (sc.interrupted) {
          playerRef.current?.stop();
          const wasForeignBlocked = foreignTurnBlockedRef.current;
          foreignTurnBlockedRef.current = false;
          const interruptedTurn = directLiveTranscriptRef.current;
          directLiveTranscriptRef.current = { userText: '', assistantText: '' };
          if (!wasForeignBlocked && (interruptedTurn.userText.trim() || interruptedTurn.assistantText.trim())) {
            void persistDirectLiveTurn(interruptedTurn.userText, interruptedTurn.assistantText);
          }
          if (isActiveRef.current) {
            syncStatus('listening');
            applyEmotionState('activelistening');
          }
          return;
        }

        const inText =
          typeof sc.inputTranscription?.text === 'string' ? sc.inputTranscription.text : '';
        if (inText) {
          directLiveTranscriptRef.current.userText += inText;
          const { valid, cleanText } = sanitizeUserMessage(
            directLiveTranscriptRef.current.userText
          );
          if (valid) {
            const langCheck = lockedLanguageRef.current
              ? resolveNextConversationLanguage({
                  currentLanguage: lockedLanguageRef.current,
                  userText: cleanText,
                })
              : null;
            if (langCheck?.shouldIgnoreForeignSpeech) {
              foreignTurnBlockedRef.current = true;
              directLiveTranscriptRef.current.assistantText = '';
              playerRef.current?.stop();
              if (statusRef.current === 'speaking' || statusRef.current === 'thinking') {
                syncStatus('listening');
                applyEmotionState('activelistening');
              }
              return;
            }
            foreignTurnBlockedRef.current = false;
            silenceTrackerRef.current.onVoiceActivity();
            if (!directLiveTranscriptRef.current.assistantText) {
              setSubtitleText(cleanText);
            }
            if (statusRef.current === 'listening') {
              syncStatus('thinking');
            }
          }
        }

        const outText =
          typeof sc.outputTranscription?.text === 'string' ? sc.outputTranscription.text : '';
        if (outText && !foreignTurnBlockedRef.current) {
          directLiveTranscriptRef.current.assistantText += outText;
          const cleanAssistant = directLiveTranscriptRef.current.assistantText.trim();
          if (cleanAssistant) {
            setSubtitleText(cleanAssistant);
            const inferredEmotion = inferEmotionFromText(cleanAssistant, 'assistant').id;
            if (inferredEmotion !== currentEmotionRef.current) {
              applyEmotionState(inferredEmotion);
            }
          }
        }

        const parts = Array.isArray(sc.modelTurn?.parts)
          ? (sc.modelTurn.parts as Array<Record<string, any>>)
          : [];
        if (!foreignTurnBlockedRef.current) {
          for (const part of parts) {
            const b64Audio =
              typeof part?.inlineData?.data === 'string' ? part.inlineData.data : '';
            if (b64Audio) {
              syncStatus('speaking');
              playerRef.current?.enqueuePcm24k(b64Audio);
            }
          }
        }

        if (sc.turnComplete) {
          const wasForeignBlocked = foreignTurnBlockedRef.current;
          foreignTurnBlockedRef.current = false;
          const finishedTurn = directLiveTranscriptRef.current;
          directLiveTranscriptRef.current = { userText: '', assistantText: '' };
          if (!wasForeignBlocked) {
            const cleanAssistant = finishedTurn.assistantText.trim();
            const finalEmotion = cleanAssistant
              ? inferEmotionFromText(cleanAssistant, 'assistant').id
              : undefined;
            if (finishedTurn.userText.trim() || cleanAssistant) {
              void persistDirectLiveTurn(finishedTurn.userText, cleanAssistant, finalEmotion);
            }
          }
          if (statusRef.current === 'thinking' && isActiveRef.current) {
            syncStatus('listening');
          }
        }
      };

      ws.onmessage = (event) => {
        if (voiceSessionSeqRef.current !== mySeq || wsRef.current !== ws) return;
        messageQueue = messageQueue
          .then(() => processLiveMessage(event.data))
          .catch(() => {});
      };

      ws.onerror = () => {
        if (voiceSessionSeqRef.current !== mySeq || wsRef.current !== ws) return;
        if (!setupCompleted && canRetryFallbackUrl && tokenData?.wsFallbackUrl) {
          ws.onopen = null;
          ws.onmessage = null;
          ws.onerror = null;
          ws.onclose = null;
          try {
            ws.close();
          } catch {
            // ignore
          }
          connectDirectGeminiLive(tokenData.wsFallbackUrl, false);
        } else {
          triggerFallback();
        }
      };

      ws.onclose = () => {
        if (voiceSessionSeqRef.current !== mySeq || wsRef.current !== ws) return;
        if (
          !setupCompleted &&
          canRetryFallbackUrl &&
          tokenData?.wsFallbackUrl &&
          isActiveRef.current &&
          !fellBack
        ) {
          connectDirectGeminiLive(tokenData.wsFallbackUrl, false);
          return;
        }
        if (isActiveRef.current && !fellBack && !usingFallbackRef.current) {
          triggerFallback();
        }
      };
    };

    connectDirectGeminiLive(tokenData.wsUrl, Boolean(tokenData.wsFallbackUrl));
  }, [
    acquireOrReuseMicStream,
    applyEmotionState,
    dismissMicToast,
    persistDirectLiveTurn,
    releaseAudioNodes,
    showMicPermissionToast,
    startFallbackVoiceLoop,
    stopAllAudioPipeline,
    syncStatus,
  ]);

  const handleToggleMic = useCallback(() => {
    if (!balanceLoaded || !stateHydratedRef.current) return;
    if (isMicActive) {
      stopAllAudioPipeline();
    } else if (!canActivateMicrophone(balanceRef.current)) {
      stopAllAudioPipeline();
      syncStatus('idle');
      setAutoCheckoutPackageId(null);
      setStarsModalOpen(true);
    } else if (
      speakingMessageIdRef.current !== null ||
      statusRef.current === 'speaking'
    ) {
      speechSyncRef.current.cancelSynthesis();
      playerRef.current?.stop();
      speakingMessageIdRef.current = null;
      setSpeakingMessageId(null);
      setAudioLevel(0);
      syncStatus('idle');
      applyEmotionState(getPersonalityArchetypeSpec(personalityArchetypeRef.current).idleEmotion);
    } else {
      void startVoiceConversation();
    }
  }, [
    applyEmotionState,
    balanceLoaded,
    isMicActive,
    startVoiceConversation,
    stopAllAudioPipeline,
    syncStatus,
  ]);

  const handleToggleMemory = async (enabled: boolean) => {
    const previous = memoryEnabled;
    setMemoryEnabled(enabled);
    const { userId, telegramUserId, tgInitData, sessionToken } = identityRef.current;
    try {
      const res = await fetch('/api/settings', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(sessionToken ? { 'x-nova-session': sessionToken } : {}),
        },
        body: JSON.stringify({
          userId,
          telegram_user_id: telegramUserId,
          tgInitData,
          memoryEnabled: enabled,
        }),
      });
      if (!res.ok) throw new Error('Failed to save setting');
    } catch {
      setMemoryEnabled(previous);
    }
  };

  const handleToggleSubtitles = async (enabled: boolean) => {
    const previous = subtitlesEnabled;
    setSubtitlesEnabled(enabled);
    const { userId, telegramUserId, tgInitData, sessionToken } = identityRef.current;
    try {
      const res = await fetch('/api/settings', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(sessionToken ? { 'x-nova-session': sessionToken } : {}),
        },
        body: JSON.stringify({
          userId,
          telegram_user_id: telegramUserId,
          tgInitData,
          subtitlesEnabled: enabled,
        }),
      });
      if (!res.ok) throw new Error('Failed to save setting');
    } catch {
      setSubtitlesEnabled(previous);
    }
  };

  const handleSelectArchetype = async (archetypeId: PersonalityArchetypeId) => {
    const previous = personalityArchetype;
    const spec = getPersonalityArchetypeSpec(archetypeId);
    personalityArchetypeRef.current = archetypeId;
    setPersonalityArchetype(archetypeId);
    setAdaptedStyle(spec.label);
    if (statusRef.current === 'idle' || statusRef.current === 'paused') {
      applyEmotionState(spec.idleEmotion);
    }

    const { userId, telegramUserId, tgInitData, sessionToken } = identityRef.current;
    try {
      const res = await fetch('/api/settings', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(sessionToken ? { 'x-nova-session': sessionToken } : {}),
        },
        body: JSON.stringify({
          userId,
          telegram_user_id: telegramUserId,
          tgInitData,
          personalityArchetype: archetypeId,
        }),
      });
      if (!res.ok) throw new Error('Failed to save personality style');
      const data = await res.json();
      if (data.settings?.personalityArchetype) {
        const normalized = normalizePersonalityArchetype(data.settings.personalityArchetype);
        personalityArchetypeRef.current = normalized;
        setPersonalityArchetype(normalized);
      }
      if (data.settings?.personalityTraits) {
        setPersonalityTraits(data.settings.personalityTraits);
      }
    } catch {
      personalityArchetypeRef.current = previous;
      setPersonalityArchetype(previous);
    }
  };

  const handleResetPersonality = async () => {
    const previousTraits = personalityTraits;
    setPersonalityTraits({ ...DEFAULT_PERSONALITY_TRAITS });
    const { userId, telegramUserId, tgInitData, sessionToken } = identityRef.current;
    try {
      const res = await fetch('/api/settings', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(sessionToken ? { 'x-nova-session': sessionToken } : {}),
        },
        body: JSON.stringify({
          userId,
          telegram_user_id: telegramUserId,
          tgInitData,
          resetPersonalityTraits: true,
        }),
      });
      if (!res.ok) throw new Error('Failed to reset personality traits');
      const data = await res.json();
      if (data.settings?.personalityTraits) {
        setPersonalityTraits(data.settings.personalityTraits);
      }
    } catch {
      setPersonalityTraits(previousTraits);
    }
  };

  const handleDeleteHistory = async () => {
    const { userId, telegramUserId, tgInitData, sessionToken } = identityRef.current;
    try {
      const res = await fetch('/api/history', {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
          ...(sessionToken ? { 'x-nova-session': sessionToken } : {}),
        },
        body: JSON.stringify({ userId, telegram_user_id: telegramUserId, tgInitData }),
      });
      if (!res.ok) {
        throw new Error('Unable to delete history');
      }
      const data = (await res.json().catch(() => ({}))) as {
        payments?: PaymentHistoryItem[];
        minuteLedger?: MinuteLedgerItem[];
      };
      hasGreetedRef.current = false;
      speechSyncRef.current.cancelSynthesis();
      speakingMessageIdRef.current = null;
      setSpeakingMessageId(null);
      setHistory([]);
      setMemories([]);
      if (Array.isArray(data.payments)) setPayments(data.payments);
      if (Array.isArray(data.minuteLedger)) setMinuteLedger(data.minuteLedger);
      setSubtitleText('');
      lockedLanguageRef.current = null;
      setLockedLanguage(null);
      setUserMood('neutral');
      setAdaptedStyle(getPersonalityArchetypeSpec(personalityArchetypeRef.current).label);
      speechSyncRef.current.setLanguage('');
    } catch {
      // ignore delete failure silently
    }
  };

  const handleSendTextMessage = async (text: string) => {
    let acceptedText = '';
    const ok = handleUserMessage(text, (clean) => {
      acceptedText = clean;
    });
    if (!ok) return;

    setSendingText(true);
    playerRef.current?.unlock();
    try {
      await runTurnRequest({
        textInput: acceptedText,
        elapsedSeconds: 0,
        awaitPlayback: false,
      });
    } catch {
      // silent standby recovery without UI error banners
    } finally {
      setSendingText(false);
    }
  };

  const handleListenMessage = useCallback(
    async (msg: HistoryMessage) => {
      if (speakingMessageIdRef.current === msg.id) {
        speechSyncRef.current.cancelSynthesis();
        playerRef.current?.stop();
        speakingMessageIdRef.current = null;
        setSpeakingMessageId(null);
        if (!isActiveRef.current) {
          syncStatus('idle');
          applyEmotionState(getPersonalityArchetypeSpec(personalityArchetypeRef.current).idleEmotion);
        }
        return;
      }

      if (secondaryEmotionTimerRef.current !== null) {
        window.clearTimeout(secondaryEmotionTimerRef.current);
        secondaryEmotionTimerRef.current = null;
      }

      playerRef.current?.unlock();
      playerRef.current?.stop();
      speechSyncRef.current.cancelSynthesis();

      const targetLang = resolveMessagePlaybackLanguage(
        msg.content,
        msg.language,
        lockedLanguage
      );
      speechSyncRef.current.setLanguage(targetLang);

      const messageEmotion = msg.emotion
        ? getEmotionSpec(msg.emotion).id
        : inferEmotionFromText(msg.content, 'assistant').id;
      setEmotionId(messageEmotion);

      let listenProsody = resolveVoiceProsody({
        emotionId: messageEmotion,
        archetypeId: personalityArchetypeRef.current,
        traits: personalityTraits,
      });
      setActiveProsody(listenProsody);

      let listenTimeline = buildEmotionTimeline({
        replyText: msg.content,
        primaryEmotionId: messageEmotion,
        archetypeId: personalityArchetypeRef.current,
      });
      setPreloadEmotions(listenTimeline.map((c) => c.emotionId));

      speakingMessageIdRef.current = msg.id;
      setSpeakingMessageId(msg.id);
      syncStatus('speaking');

      const { userId, telegramUserId, tgInitData, sessionToken } = identityRef.current;

      let lastCueIdx = 0;
      const applyListenCueProgress = (progress: number) => {
        if (speakingMessageIdRef.current !== msg.id) return;
        for (let i = lastCueIdx + 1; i < listenTimeline.length; i++) {
          if (progress >= listenTimeline[i].atProgress) {
            lastCueIdx = i;
            setEmotionId(listenTimeline[i].emotionId);
            setActiveProsody(listenTimeline[i].prosody);
          }
        }
      };

      try {
        let playedNativeTts = false;
        try {
          const res = await fetch('/api/tts', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(sessionToken ? { 'x-nova-session': sessionToken } : {}),
            },
            signal: AbortSignal.timeout(20000),
            body: JSON.stringify({
              userId,
              telegram_user_id: telegramUserId,
              tgInitData,
              text: msg.content,
              language: targetLang,
              emotion: messageEmotion,
            }),
          });
          if (res.ok && speakingMessageIdRef.current === msg.id) {
            const data = (await res.json()) as {
              audioBase64?: string;
              language?: string;
              voiceProsody?: VoiceProsodyProfile;
              emotionTimeline?: EmotionTimelineCue[];
            };
            if (data.voiceProsody) {
              listenProsody = data.voiceProsody;
              setActiveProsody(data.voiceProsody);
            }
            if (Array.isArray(data.emotionTimeline) && data.emotionTimeline.length > 0) {
              listenTimeline = data.emotionTimeline;
              setPreloadEmotions(data.emotionTimeline.map((c) => c.emotionId));
            }
            if (data.audioBase64 && playerRef.current && speakingMessageIdRef.current === msg.id) {
              await playerRef.current.playWavBase64(data.audioBase64, {
                playbackRate: listenProsody.wavPlaybackRate,
                onProgress: (progress) => applyListenCueProgress(progress),
              });
              playedNativeTts = true;
            }
          }
        } catch {
          // Fall back to compatible browser synthesis if server TTS is unreachable
        }

        if (
          !playedNativeTts &&
          speakingMessageIdRef.current === msg.id &&
          typeof window !== 'undefined' &&
          'speechSynthesis' in window
        ) {
          await speechSyncRef.current.speakWithSynthesis(msg.content, targetLang, {
            rate: listenProsody.speakingRate,
            pitch: listenProsody.pitchShift,
            onProgress: (progress) => applyListenCueProgress(progress),
          });
        }
      } finally {
        if (speakingMessageIdRef.current === msg.id) {
          speakingMessageIdRef.current = null;
          setSpeakingMessageId(null);
          syncStatus(isActiveRef.current ? 'listening' : 'idle');
          if (!isActiveRef.current) {
            const idleId = getPersonalityArchetypeSpec(personalityArchetypeRef.current).idleEmotion;
            setEmotionId(idleId);
            setActiveProsody(
              resolveVoiceProsody({
                emotionId: idleId,
                archetypeId: personalityArchetypeRef.current,
              })
            );
          }
        }
      }
    },
    [lockedLanguage, personalityTraits, syncStatus]
  );

  const mode: NovaMode = resolveNovaMode(balance);
  const timeExhausted = balanceLoaded && mode === 'TEXT_ONLY';

  const handlePaymentConfirmed = useCallback(
    (
      nextBalance: BalanceState,
      nextHistory?: HistoryMessage[],
      nextPayments?: PaymentHistoryItem[],
      nextMinuteLedger?: MinuteLedgerItem[]
    ) => {
      balanceRef.current = nextBalance;
      setBalance(nextBalance);
      if (Array.isArray(nextHistory)) {
        historyRef.current = nextHistory;
        setHistory(nextHistory);
      }
      if (Array.isArray(nextPayments)) {
        paymentsRef.current = nextPayments;
        setPayments(nextPayments);
      }
      if (Array.isArray(nextMinuteLedger)) {
        minuteLedgerRef.current = nextMinuteLedger;
        setMinuteLedger(nextMinuteLedger);
      }
      persistLocalSnapshot();
      void refreshHistoryFromServer();
      setStarsModalOpen(false);
      setAutoCheckoutPackageId(null);
    },
    [persistLocalSnapshot, refreshHistoryFromServer]
  );

  return (
    <main
      className="relative w-full h-[100dvh] overflow-hidden bg-[#05070a]"
      data-mode={mode}
      data-balance-loaded={String(balanceLoaded)}
      data-mic-locked={String(timeExhausted)}
      data-voice-status={status}
      data-voice-state={voiceState}
      data-voice-init-phase={voiceInitPhase}
      data-audio-nodes={audioNodesStatus}
      data-locked-language={lockedLanguage ?? ''}
      data-speech-lang={lockedLanguage ?? speechSyncRef.current.getLanguage()}
      data-emotion-id={emotionId}
      data-voice-rate={activeProsody.speakingRate}
      data-voice-pitch={activeProsody.pitchShift}
      data-voice-intonation={activeProsody.intonationArc}
      data-user-mood={userMood}
      data-adapted-style={adaptedStyle}
      data-personality-archetype={personalityArchetype}
      data-personality-interactions={personalityTraits.interactionsCount}
    >
      {/* Full-screen NOVA emotion video background */}
      <NovaVideoStage
        emotionId={emotionId}
        isSpeaking={status === 'speaking'}
        isListening={status === 'listening'}
        transitionMs={activeProsody.videoTransitionMs}
        playbackRate={activeProsody.videoPlaybackRate}
        preloadEmotions={preloadEmotions}
      />

      {/* Top-left large bright green timer + top-right Buy Minutes button */}
      <TopTimerBar
        totalSecondsRemaining={balance.totalSecondsRemaining}
        freeSecondsRemaining={balance.freeSecondsRemaining}
        paidSecondsRemaining={balance.paidSecondsRemaining}
        dailyFreeMinutes={balance.dailyFreeMinutes}
        nextFreeResetAt={balance.nextFreeResetAt}
        isMicActive={isMicActive}
        isLoadingBalance={!balanceLoaded}
        onDailyResetReached={() => void refreshHistoryFromServer()}
        onOpenBuyModal={() => {
          setAutoCheckoutPackageId(null);
          setStarsModalOpen(true);
        }}
        onOpenHistoryDrawer={() => {
          setChatInitialSettingsOpen(true);
          setHistoryDrawerOpen(true);
          void refreshHistoryFromServer();
        }}
      />

      {/* Compact top notification shown strictly when user denied microphone permission */}
      {micPermissionToast && !historyDrawerOpen && !starsModalOpen && (
        <div
          role="alert"
          aria-live="assertive"
          data-testid="mic-permission-toast"
          className="fixed top-[max(4.75rem,calc(env(safe-area-inset-top)+4.1rem))] inset-x-4 z-30 mx-auto max-w-md flex items-center justify-between gap-3 px-4 py-2.5 rounded-xl bg-[#0e161d]/92 backdrop-blur-xl border border-amber-400/45 text-amber-50 text-xs sm:text-sm font-medium shadow-[0_12px_32px_rgba(0,0,0,0.65)]"
        >
          <span className="leading-snug">{micPermissionToast}</span>
          <button
            type="button"
            onClick={dismissMicToast}
            aria-label="Dismiss microphone notice"
            data-testid="dismiss-mic-toast-button"
            className="shrink-0 w-7 h-7 rounded-lg bg-white/10 hover:bg-white/20 text-white/80 hover:text-white inline-flex items-center justify-center transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>
      )}

      {/* Voice Mode: Bottom center large glowing microphone button (only while minutes remain) */}
      {!timeExhausted && (
        <MicController
          status={status}
          voiceInitPhase={voiceInitPhase}
          audioLevel={audioLevel}
          subtitleText={subtitleText}
          showSubtitles={subtitlesEnabled}
          disabled={!balanceLoaded}
          onToggleMic={handleToggleMic}
        />
      )}

      {/* Bottom-Right Corner: Neat English Chat Button opening Telegram-style Chat (NO AI avatar on button) */}
      {!historyDrawerOpen && !starsModalOpen && (
        <button
          type="button"
          onClick={() => {
            setChatInitialSettingsOpen(false);
            setHistoryDrawerOpen(true);
            void refreshHistoryFromServer();
          }}
          aria-label="Open Chat"
          data-testid="bottom-right-chat-button"
          className={`fixed right-4 sm:right-6 z-20 ${
            timeExhausted
              ? 'bottom-[max(9rem,calc(env(safe-area-inset-bottom)+8rem))]'
              : 'bottom-[max(1.75rem,env(safe-area-inset-bottom))]'
          } min-h-[46px] px-4 py-2.5 rounded-full bg-[#17212b]/90 hover:bg-[#22303f] active:scale-[0.97] backdrop-blur-xl border border-[#64b5f6]/45 text-white text-sm font-semibold flex items-center gap-2 shadow-[0_8px_28px_rgba(0,0,0,0.6)] transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#64b5f6]`}
        >
          <MessageCircle className="w-4 h-4 text-[#64b5f6] shrink-0" aria-hidden="true" />
          <span>Chat</span>
          {history.length > 0 && (
            <span className="min-w-[20px] h-5 px-1.5 rounded-full bg-[#2b5278] text-[#bfe3ff] text-[11px] font-bold inline-flex items-center justify-center tabular-nums">
              {history.length}
            </span>
          )}
        </button>
      )}

      {/* TEXT_ONLY Post-30m Voice Lock Bar: locked Mic trigger + Stars packages */}
      <TextFallbackDock
        visible={timeExhausted && !starsModalOpen && !historyDrawerOpen}
        nextFreeResetAt={balance.nextFreeResetAt}
        dailyFreeMinutes={balance.dailyFreeMinutes}
        packages={starPackages}
        onSelectPackage={(pkgId) => {
          setAutoCheckoutPackageId(pkgId);
          setStarsModalOpen(true);
        }}
        onUnlockMic={() => {
          setAutoCheckoutPackageId(null);
          setStarsModalOpen(true);
        }}
      />

      {/* Real Telegram Stars checkout modal */}
      <TelegramStarsModal
        open={starsModalOpen}
        userId={identityRef.current.userId}
        tgInitData={identityRef.current.tgInitData}
        sessionToken={identityRef.current.sessionToken}
        tzOffsetMinutes={identityRef.current.tzOffsetMinutes}
        packages={starPackages}
        telegramBotUsername={telegramBotUsername}
        autoCheckoutPackageId={autoCheckoutPackageId}
        balance={balance}
        onClose={() => {
          setStarsModalOpen(false);
          setAutoCheckoutPackageId(null);
        }}
        onPaymentConfirmed={handlePaymentConfirmed}
      />

      {/* Slide-over Telegram-Style Chat, Personality & Settings Drawer */}
      <HistoryDrawer
        open={historyDrawerOpen}
        initialSettingsOpen={chatInitialSettingsOpen}
        history={history}
        memories={memories}
        balance={balance}
        payments={payments}
        minuteLedger={minuteLedger}
        memoryEnabled={memoryEnabled}
        subtitlesEnabled={subtitlesEnabled}
        lockedLanguage={lockedLanguage}
        personalityArchetype={personalityArchetype}
        personalityTraits={personalityTraits}
        micLocked={timeExhausted}
        sendingText={sendingText}
        speakingMessageId={speakingMessageId}
        onClose={() => setHistoryDrawerOpen(false)}
        onToggleMemory={(val) => void handleToggleMemory(val)}
        onToggleSubtitles={(val) => void handleToggleSubtitles(val)}
        onSelectArchetype={(id) => void handleSelectArchetype(id)}
        onResetPersonality={() => void handleResetPersonality()}
        onDeleteHistory={handleDeleteHistory}
        onSendTextMessage={handleSendTextMessage}
        onListenMessage={(msg) => void handleListenMessage(msg)}
      />

      {/* Global tactile ripple animation on tap */}
      <TapRippleOverlay />
    </main>
  );
}
