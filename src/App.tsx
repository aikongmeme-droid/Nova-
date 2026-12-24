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
  getEmotionSpec,
  inferEmotionFromText,
  selectEditorialThinkingEmotion,
  selectPostSpeechListeningEmotion,
} from './shared/emotions';
import { MAX_VOICE_MESSAGE_LENGTH, sanitizeUserMessage } from './shared/inputFilter';
import {
  CHAT_HISTORY_CONTEXT_LIMIT,
  HISTORY_CONTEXT_LIMIT,
  restoreFailedTurnSeconds,
} from './shared/aiFailover';
import {
  type CallLanguageMode,
  detectShortLangFromText,
  resolveCallSttLang,
  resolveInitialSpeechHintLang,
  resolveMessagePlaybackLanguage,
  resolveVoiceCallReplyLanguage,
  toShortVoiceLang,
} from './shared/languageLock';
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
import { ChatDrawer } from './components/ChatDrawer';
import { DeviceHistoryDrawer } from './components/DeviceHistoryDrawer';
import { MicController, NovaVoiceStatus } from './components/MicController';
import { NovaVideoStage } from './components/NovaVideoStage';
import { TapRippleOverlay } from './components/TapRippleOverlay';
import { TelegramStarsModal } from './components/TelegramStarsModal';
import { TextFallbackDock } from './components/TextFallbackDock';
import { TopTimerBar } from './components/TopTimerBar';
import {
  getClientIdentity,
  getTelegramWebApp,
  rotateWebIdentity,
  setStoredSessionToken,
} from './utils/clientIdentity';
import {
  FAST_END_OF_SPEECH_MS,
  type MicPermissionState,
  NOVA_TENDER_VOICE_NAME,
  NOVA_TENDER_VOICE_PITCH,
  NOVA_TENDER_VOICE_RATE,
  SpeechSyncController,
  cancelChatMessageTts,
  getSharedAudioContext,
  getSharedFallbackAudioElement,
  isSpeechRecognitionSupported,
  isSpeechSynthesisSupported,
  loadLockedVoiceProfile,
  queryMicPermissionState,
  resolveStrictTtsLanguageFromText,
  saveLockedVoiceProfile,
} from './utils/speechSync';
import {
  hasActiveMicStream,
  releaseMicStreamSingleton,
} from './utils/micStreamSingleton';
import {
  type RecordedFallbackAudio,
  VoiceFallbackRecorderController,
  isMediaRecorderFallbackSupported,
} from './utils/voiceFallbackRecorder';
import type { VoiceInitPhase } from './utils/voicePipeline';
import {
  type HistoryMessage,
  type MemoryFact,
  type MinuteLedgerItem,
  type PaymentHistoryItem,
  type PurchaseLedgerItem,
  toPurchaseLedgerItems,
} from './shared/userStateTypes';
import {
  loadLocalUserState,
  mergeChatHistoryLocally,
  saveLocalUserState,
} from './utils/userStateStorage';
import {
  NOVA_CHAT_INDEXEDDB_MAX_MESSAGES,
  clearChatMessagesInDb,
  migrateLegacyLocalStorageHistory,
  saveChatMessagesToDb,
} from './utils/chatIndexedDb';
import { SILENCE_AUTO_STOP_MS, SilenceAutoStopTracker } from './utils/silenceTimeout';
import {
  buildKeepaliveUserStateBody,
  dispatchUserStateFlush,
} from './utils/unloadFlush';
import {
  type VoiceLoopEvent,
  type VoiceLoopState,
  mapVoiceStateToUiStatus,
  transitionVoiceLoopState,
} from './utils/voiceStateMachine';

const ACTIVE_CALL_SYNC_INTERVAL_MS = 18_000;
const BUFFER_SYNC_INTERVAL_MS = 240_000;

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
  const [purchaseHistory, setPurchaseHistory] = useState<PurchaseLedgerItem[]>([]);
  const purchaseHistoryRef = useRef<PurchaseLedgerItem[]>([]);
  const [firstSeenTimestamp, setFirstSeenTimestamp] = useState<number | null>(null);
  const [historyDrawerOpen, setHistoryDrawerOpen] = useState<boolean>(false);
  const [turnLogs, setTurnLogs] = useState<string[]>([]);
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
  const [fallbackRecording, setFallbackRecording] = useState<boolean>(false);
  const [emotionId, setEmotionId] = useState<string>('friendlysmile');
  const [activeProsody, setActiveProsody] = useState<VoiceProsodyProfile>(() =>
    resolveVoiceProsody({ emotionId: 'friendlysmile' })
  );
  const [preloadEmotions, setPreloadEmotions] = useState<string[]>([]);
  const [userMood, setUserMood] = useState<string>('neutral');
  const [adaptedStyle, setAdaptedStyle] = useState<string>('Natural Blend');
  const [audioLevel, setAudioLevel] = useState<number>(0);
  const [subtitleText, setSubtitleText] = useState<string>('');
  const [subtitleProgress, setSubtitleProgress] = useState<number>(0);
  const [userSubtitleText, setUserSubtitleText] = useState<string>('');
  const [subtitleNeedsTapToHear, setSubtitleNeedsTapToHear] = useState<boolean>(false);
  const [canReplaySubtitle, setCanReplaySubtitle] = useState<boolean>(false);
  const [subtitleTtsError, setSubtitleTtsError] = useState<string | null>(null);

  const [starsModalOpen, setStarsModalOpen] = useState<boolean>(false);
  const [chatDrawerOpen, setChatDrawerOpen] = useState<boolean>(false);
  const [chatSending, setChatSending] = useState<boolean>(false);
  const [chatCooldownSec, setChatCooldownSec] = useState<number>(0);
  const [chatError, setChatError] = useState<string | null>(null);
  const chatCooldownTimerRef = useRef<number | null>(null);
  const [autoCheckoutPackageId, setAutoCheckoutPackageId] = useState<StarPackageId | null>(null);
  const [nativeLanguage, setNativeLanguage] = useState<string | null>(null);
  const nativeLanguageRef = useRef<string | null>(null);
  const [micPermission, setMicPermission] = useState<MicPermissionState>('unknown');
  const [micPermissionToast, setMicPermissionToast] = useState<string | null>(null);
  const micToastTimerRef = useRef<number | null>(null);
  const [callLangMode, setCallLangMode] = useState<CallLanguageMode>('auto');
  const callLangModeRef = useRef<CallLanguageMode>('auto');
  const [callDiag, setCallDiag] = useState<{
    sttLang: string;
    lastTranscript: string;
    llmLang: string;
    ttsLang: string;
    err: string;
  }>({
    sttLang: 'auto',
    lastTranscript: '',
    llmLang: '-',
    ttsLang: '-',
    err: '',
  });

  // Web Speech API controller (Auto mode — NO hardcoded en-US!), single fallback MediaRecorder, & buffered D1 sync refs
  const speechSyncRef = useRef<SpeechSyncController>(new SpeechSyncController(''));
  const fallbackRecorderRef = useRef<VoiceFallbackRecorderController>(
    new VoiceFallbackRecorderController()
  );
  const voiceModeRef = useRef<'speech_recognition' | 'manual_fallback'>('speech_recognition');
  const fallbackAudioRef = useRef<HTMLAudioElement | null>(null);
  const fallbackAudioObjectUrlRef = useRef<string | null>(null);
  const fallbackAudioBufferSourceRef = useRef<AudioBufferSourceNode | null>(null);
  const webViewTtsNeedsServerRef = useRef<boolean>(
    loadLockedVoiceProfile()?.engine === 'server'
  );
  const lockedVoiceEngineRef = useRef<'server' | 'device' | null>(
    loadLockedVoiceProfile()?.engine ?? null
  );
  const practiceLanguageVersionRef = useRef<number>(0);
  const lastVoiceTranscriptRef = useRef<{ text: string; at: number } | null>(null);
  const lastAiReplyRef = useRef<{
    text: string;
    lang: string;
    rate: number;
    pitch: number;
    emotionId: string;
  } | null>(null);
  const inFlightVoiceTurnRef = useRef<boolean>(false);
  const hasUnsyncedStateRef = useRef<boolean>(false);
  const lastD1FlushAtRef = useRef<number>(Date.now());
  const lastTopicRef = useRef<string | null>(null);
  const audioPulseTimerRef = useRef<number | null>(null);
  const voiceSessionSeqRef = useRef<number>(0);
  const turnSeqRef = useRef<number>(0);
  const activeTurnAbortRef = useRef<AbortController | null>(null);
  const statusRef = useRef<NovaVoiceStatus>('idle');
  const voiceStateRef = useRef<VoiceLoopState>('IDLE');
  const isActiveRef = useRef<boolean>(false);
  const hasGreetedRef = useRef<boolean>(false);
  const currentEmotionRef = useRef<string>('friendlysmile');
  const secondaryEmotionTimerRef = useRef<number | null>(null);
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
      lastTopic: lastTopicRef.current,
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

  const flushBufferedUserState = useCallback(
    async (options?: {
      isUnloading?: boolean;
      sessionAction?: 'stop';
      force?: boolean;
    }) => {
      const id = identityRef.current;
      if (
        !stateHydratedRef.current ||
        (!id.sessionToken && !id.tgInitData && !id.telegramUserId)
      ) {
        return;
      }

      const pendingSec = Math.max(0, Math.floor(callElapsedSecondsRef.current));
      const hadUnsynced = hasUnsyncedStateRef.current;
      if (!options?.force && !options?.sessionAction && !hadUnsynced && pendingSec === 0) {
        return;
      }

      callElapsedSecondsRef.current = 0;
      hasUnsyncedStateRef.current = false;
      lastD1FlushAtRef.current = Date.now();

      const flushPayload = {
        userId: id.userId,
        telegramUserId: id.telegramUserId,
        tgInitData: id.tgInitData,
        sessionToken: id.sessionToken,
        tzOffsetMinutes: id.tzOffsetMinutes,
        remainingSeconds: balanceRef.current.totalSecondsRemaining,
        elapsedSeconds: pendingSec,
        ...(options?.sessionAction ? { sessionAction: options.sessionAction } : {}),
        settings: {
          lockedLanguage: lockedLanguageRef.current,
        },
        lastTopic: lastTopicRef.current,
      };

      if (options?.isUnloading) {
        hasFlushedUnloadRef.current = true;
        persistLocalSnapshot();
        dispatchUserStateFlush({
          payload: flushPayload,
          preferBeacon: true,
        });
        return;
      }

      try {
        const res = await fetch('/api/user-state', {
          method: 'POST',
          keepalive: true,
          headers: {
            'Content-Type': 'application/json',
            ...(id.sessionToken ? { 'x-nova-session': id.sessionToken } : {}),
          },
          body: buildKeepaliveUserStateBody(flushPayload),
        });
        if (!res.ok) throw new Error('Sync failed');
        const data = (await res.json()) as Record<string, unknown>;
        if (data?.balance) {
          const serverBal = data.balance as BalanceState;
          setBalance((prev) => {
            const next = mergeMonotonicOrCreditedBalance(prev, serverBal);
            balanceRef.current = next;
            return next;
          });
        }
        if (Array.isArray(data?.payments) && data.payments.length > 0) {
          paymentsRef.current = data.payments as PaymentHistoryItem[];
          setPayments(data.payments as PaymentHistoryItem[]);
        }
        if (Array.isArray(data?.minuteLedger) && data.minuteLedger.length > 0) {
          minuteLedgerRef.current = data.minuteLedger as MinuteLedgerItem[];
          setMinuteLedger(data.minuteLedger as MinuteLedgerItem[]);
        }
        if (Array.isArray(data?.purchase_history)) {
          const ph = data.purchase_history as PurchaseLedgerItem[];
          purchaseHistoryRef.current = ph;
          setPurchaseHistory(ph);
        }
        if (Array.isArray(data?.memories) && data.memories.length > 0) {
          memoriesRef.current = data.memories as MemoryFact[];
          setMemories(data.memories as MemoryFact[]);
        }
        if (typeof data?.lastTopic === 'string' && data.lastTopic) {
          lastTopicRef.current = data.lastTopic;
        }
      } catch {
        if (pendingSec > 0) {
          callElapsedSecondsRef.current += pendingSec;
        }
        if (hadUnsynced) {
          hasUnsyncedStateRef.current = true;
        }
      }
    },
    [persistLocalSnapshot]
  );

  const stopFallbackAudio = useCallback(() => {
    const audio = fallbackAudioRef.current;
    fallbackAudioRef.current = null;
    if (fallbackAudioBufferSourceRef.current) {
      try {
        fallbackAudioBufferSourceRef.current.onended = null;
        fallbackAudioBufferSourceRef.current.stop();
        fallbackAudioBufferSourceRef.current.disconnect();
      } catch {
        // ignore audio buffer stop errors
      }
      fallbackAudioBufferSourceRef.current = null;
    }
    if (audio) {
      try {
        audio.removeAttribute('data-unlocking');
        audio.onended = null;
        audio.onerror = null;
        audio.ontimeupdate = null;
        audio.pause();
        audio.src = '';
      } catch {
        // ignore audio stop errors
      }
    }
    if (fallbackAudioObjectUrlRef.current) {
      try {
        URL.revokeObjectURL(fallbackAudioObjectUrlRef.current);
      } catch {
        // ignore revoke errors
      }
      fallbackAudioObjectUrlRef.current = null;
    }
  }, []);

  const releaseActiveMicStream = useCallback(() => {
    releaseMicStreamSingleton();
  }, []);

  const stopAllAudioPipeline = useCallback(
    (options?: { isUnloading?: boolean; skipServerStop?: boolean }) => {
      const isUnloading = Boolean(options?.isUnloading);
      const skipServerStop = Boolean(options?.skipServerStop);
      const wasActiveSession =
        isActiveRef.current ||
        activeServerSessionStartedRef.current ||
        speechSyncRef.current.isRecognitionRunning() ||
        fallbackRecorderRef.current.isRecording() ||
        hasActiveMicStream() ||
        hasUnsyncedStateRef.current ||
        callElapsedSecondsRef.current > 0;

      if (!isUnloading) {
        setVoiceInitPhase('stopping');
      }
      isActiveRef.current = false;
      voiceModeRef.current = 'speech_recognition';
      voiceStateRef.current = 'IDLE';
      statusRef.current = 'idle';
      voiceSessionSeqRef.current += 1;
      silenceTrackerRef.current.reset();

      if (secondaryEmotionTimerRef.current !== null) {
        window.clearTimeout(secondaryEmotionTimerRef.current);
        secondaryEmotionTimerRef.current = null;
      }

      if (audioPulseTimerRef.current !== null) {
        window.clearTimeout(audioPulseTimerRef.current);
        audioPulseTimerRef.current = null;
      }

      turnSeqRef.current += 1;
      activeTurnAbortRef.current?.abort();
      activeTurnAbortRef.current = null;
      fallbackRecorderRef.current.cancel();
      speechSyncRef.current.stopRecognition();
      speechSyncRef.current.cancelSynthesis();
      stopFallbackAudio();
      releaseActiveMicStream();
      inFlightVoiceTurnRef.current = false;
      inFlightTurnCountRef.current = 0;
      heldTurnSecondsRef.current = 0;

      if (!isUnloading) {
        setFallbackRecording(false);
        setAudioLevel(0);
        setVoiceState('IDLE');
        setStatus('idle');
        setVoiceInitPhase('idle');
        applyEmotionState(getPersonalityArchetypeSpec(personalityArchetypeRef.current).idleEmotion);
      }

      if (!skipServerStop && wasActiveSession) {
        const hadServerSession = activeServerSessionStartedRef.current;
        activeServerSessionStartedRef.current = false;
        void flushBufferedUserState({
          isUnloading,
          ...(hadServerSession ? { sessionAction: 'stop' as const } : {}),
          force: hadServerSession,
        });
      }
    },
    [applyEmotionState, flushBufferedUserState, releaseActiveMicStream, stopFallbackAudio]
  );

  const syncStatus = useCallback(
    (next: NovaVoiceStatus | ((prev: NovaVoiceStatus) => NovaVoiceStatus)) => {
      const updateStateMachine = (resolvedStatus: NovaVoiceStatus) => {
        const mappedState: VoiceLoopState =
          resolvedStatus === 'requesting_permission'
            ? 'REQUESTING_PERMISSION'
            : resolvedStatus === 'speaking'
              ? 'SPEAKING'
              : resolvedStatus === 'processing'
                ? 'PROCESSING'
                : resolvedStatus === 'thinking'
                  ? 'THINKING'
                  : resolvedStatus === 'recovering'
                    ? 'RECOVERING'
                    : resolvedStatus === 'microphone_busy'
                      ? 'MICROPHONE_BUSY'
                      : resolvedStatus === 'manual_fallback'
                        ? 'MANUAL_FALLBACK'
                        : resolvedStatus === 'muted'
                          ? 'MUTED'
                          : resolvedStatus === 'paused'
                            ? 'PAUSED'
                            : resolvedStatus === 'stopped'
                              ? 'STOPPED'
                              : resolvedStatus === 'listening' || resolvedStatus === 'connecting'
                                ? 'LISTENING'
                                : 'IDLE';
        voiceStateRef.current = mappedState;
        speechSyncRef.current.setLoopState(mappedState);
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
        stopRequested: !isActiveRef.current && event.type !== 'START_SESSION' && event.type !== 'REQUEST_PERMISSION',
        fallbackActive: voiceModeRef.current === 'manual_fallback',
      });
      voiceStateRef.current = nextState;
      speechSyncRef.current.setLoopState(nextState);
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
      const resolvedUid = identityRef.current.userId;
      const localSnap = loadLocalUserState(resolvedUid) ?? cachedLocal;

      // Permanent device-only storage: losslessly merge legacy localStorage history into IndexedDB.
      const legacyLocalHistory = localSnap?.history ?? [];
      const initialMerged = mergeChatHistoryLocally(
        historyRef.current,
        legacyLocalHistory,
        NOVA_CHAT_INDEXEDDB_MAX_MESSAGES
      );
      historyRef.current = initialMerged;
      setHistory(initialMerged);
      void migrateLegacyLocalStorageHistory(legacyLocalHistory).then((allFromDb) => {
        if (allFromDb.length === 0 && historyRef.current.length === 0) return;
        const combined = mergeChatHistoryLocally(
          allFromDb,
          historyRef.current,
          NOVA_CHAT_INDEXEDDB_MAX_MESSAGES
        );
        historyRef.current = combined;
        setHistory(combined);
      });

      const serverMemories = Array.isArray(data.memories) ? (data.memories as MemoryFact[]) : [];
      const nextMemories = serverMemories.length > 0 ? serverMemories : (localSnap?.memories ?? []);
      memoriesRef.current = nextMemories;
      setMemories(nextMemories);

      const serverPayments = Array.isArray(data.payments)
        ? (data.payments as PaymentHistoryItem[])
        : [];
      const nextPayments =
        serverPayments.length > 0 ? serverPayments : (localSnap?.payments ?? []);
      paymentsRef.current = nextPayments;
      setPayments(nextPayments);

      const rawPurchaseLedger = Array.isArray(data.purchase_history)
        ? (data.purchase_history as PurchaseLedgerItem[])
        : toPurchaseLedgerItems(nextPayments);
      purchaseHistoryRef.current = rawPurchaseLedger;
      setPurchaseHistory(rawPurchaseLedger);

      const rawFirstSeen =
        typeof data.first_seen_at === 'number' && Number.isFinite(data.first_seen_at)
          ? data.first_seen_at
          : typeof data.firstSeenTimestamp === 'number' && Number.isFinite(data.firstSeenTimestamp)
            ? data.firstSeenTimestamp
            : null;
      if (rawFirstSeen) {
        setFirstSeenTimestamp(rawFirstSeen);
      }

      const rawLedger = Array.isArray(data.minuteLedger)
        ? (data.minuteLedger as MinuteLedgerItem[])
        : Array.isArray(data.balanceHistory)
          ? (data.balanceHistory as MinuteLedgerItem[])
          : [];
      const nextLedger = rawLedger.length > 0 ? rawLedger : (localSnap?.minuteLedger ?? []);
      minuteLedgerRef.current = nextLedger;
      setMinuteLedger(nextLedger);

      if (typeof data.lastTopic === 'string' && data.lastTopic) {
        lastTopicRef.current = data.lastTopic;
      } else if (localSnap?.lastTopic) {
        lastTopicRef.current = localSnap.lastTopic;
      }

      if (data.settings && typeof data.settings === 'object') {
        const s = data.settings as Record<string, unknown>;
        setMemoryEnabled(
          localSnap?.settings ? Boolean(localSnap.settings.memoryEnabled) : Boolean(s.memoryEnabled)
        );
        setSubtitlesEnabled(
          localSnap?.settings
            ? Boolean(localSnap.settings.subtitlesEnabled)
            : Boolean(s.subtitlesEnabled)
        );
        const serverLockedLang =
          typeof s.lockedLanguage === 'string' && s.lockedLanguage.trim()
            ? s.lockedLanguage.trim()
            : typeof data.practiceLanguage === 'string' && data.practiceLanguage.trim()
              ? data.practiceLanguage.trim()
              : null;
        const serverNativeLang =
          typeof data.nativeLanguage === 'string' && data.nativeLanguage.trim()
            ? data.nativeLanguage.trim()
            : typeof data.native_language === 'string' && data.native_language.trim()
              ? data.native_language.trim()
              : null;
        if (serverNativeLang && !nativeLanguageRef.current) {
          nativeLanguageRef.current = serverNativeLang;
          setNativeLanguage(serverNativeLang);
        }
        const hasPriorHistory = initialMerged.length > 0;
        const rawServerLocked =
          serverLockedLang === 'en-US' && !hasPriorHistory && !localSnap?.settings?.lockedLanguage
            ? null
            : serverLockedLang;
        const effectiveLocked =
          localSnap?.settings?.lockedLanguage ?? rawServerLocked ?? null;
        lockedLanguageRef.current = effectiveLocked;
        setLockedLanguage(effectiveLocked);
        speechSyncRef.current.setLanguage(
          resolveInitialSpeechHintLang({
            lockedLanguage: effectiveLocked,
            nativeLanguage: nativeLanguageRef.current,
            browserLanguage: typeof navigator !== 'undefined' ? navigator.language : null,
            historyCount: initialMerged.length,
          })
        );
        const rawArchetype =
          localSnap?.settings?.personalityArchetype &&
          localSnap.settings.personalityArchetype !== 'adaptive'
            ? localSnap.settings.personalityArchetype
            : typeof s.personalityArchetype === 'string' && s.personalityArchetype
              ? s.personalityArchetype
              : localSnap?.settings?.personalityArchetype;
        if (typeof rawArchetype === 'string' && rawArchetype) {
          const normalized = normalizePersonalityArchetype(rawArchetype);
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
      } else if (localSnap?.settings) {
        setMemoryEnabled(Boolean(localSnap.settings.memoryEnabled));
        setSubtitlesEnabled(Boolean(localSnap.settings.subtitlesEnabled));
        const localLocked =
          initialMerged.length > 0 ? (localSnap.settings.lockedLanguage ?? null) : localSnap.settings.lockedLanguage ?? null;
        lockedLanguageRef.current = localLocked;
        setLockedLanguage(localLocked);
        speechSyncRef.current.setLanguage(
          resolveInitialSpeechHintLang({
            lockedLanguage: localLocked,
            nativeLanguage: nativeLanguageRef.current,
            browserLanguage: typeof navigator !== 'undefined' ? navigator.language : null,
            historyCount: initialMerged.length,
          })
        );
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
          throw new Error('Failed to initialize NOVA session.');
        }
        stateData = (await sessRes.json()) as Record<string, unknown>;
      }

      applyServerStatePayload(stateData);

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
        if (cachedLocal.history.length > 0) {
          historyRef.current = cachedLocal.history;
          setHistory(cachedLocal.history);
        }
        if (cachedLocal.memories.length > 0) {
          memoriesRef.current = cachedLocal.memories;
          setMemories(cachedLocal.memories);
        }
        if (cachedLocal.payments.length > 0) setPayments(cachedLocal.payments);
        if (cachedLocal.minuteLedger.length > 0) setMinuteLedger(cachedLocal.minuteLedger);
        lastTopicRef.current = cachedLocal.lastTopic ?? null;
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
    };
  }, [applyEmotionState, stopAllAudioPipeline]);

  // Query browser microphone permission status passively on mount
  useEffect(() => {
    void queryMicPermissionState().then(setMicPermission);
  }, []);

  // Periodic D1 flush: every 20s during active voice calls, 240s while idle to conserve writes
  useEffect(() => {
    const syncTimer = window.setInterval(() => {
      if (!stateHydratedRef.current) return;
      if (!hasUnsyncedStateRef.current && callElapsedSecondsRef.current === 0) return;
      const cadenceMs = isActiveRef.current
        ? ACTIVE_CALL_SYNC_INTERVAL_MS
        : BUFFER_SYNC_INTERVAL_MS;
      if (Date.now() - lastD1FlushAtRef.current >= cadenceMs) {
        void flushBufferedUserState();
      }
    }, ACTIVE_CALL_SYNC_INTERVAL_MS);

    return () => window.clearInterval(syncTimer);
  }, [flushBufferedUserState]);

  // Pause safely when Telegram / browser goes to background; stop completely only on page unload
  useEffect(() => {
    const hasOpenMicHardware = () =>
      isActiveRef.current ||
      speechSyncRef.current.isRecognitionRunning() ||
      fallbackRecorderRef.current.isRecording() ||
      hasActiveMicStream();

    const onVisibilityChange = () => {
      if (document.hidden) {
        if (isActiveRef.current) {
          fallbackRecorderRef.current.cancel();
          setFallbackRecording(false);
          speechSyncRef.current.pauseRecognition('PAUSED');
          speechSyncRef.current.cancelSynthesis();
          stopFallbackAudio();
          releaseActiveMicStream();
          setAudioLevel(0);
          silenceTrackerRef.current.reset();
          if (statusRef.current !== 'muted' && statusRef.current !== 'paused') {
            dispatchVoiceEvent({ type: 'PAUSE_MIC' });
          }
          if (hasUnsyncedStateRef.current || callElapsedSecondsRef.current > 0) {
            void flushBufferedUserState();
          }
        } else if (hasOpenMicHardware() || callElapsedSecondsRef.current > 0 || hasUnsyncedStateRef.current) {
          stopAllAudioPipeline({ isUnloading: false });
        } else if (stateHydratedRef.current) {
          persistLocalSnapshot();
        }
      } else {
        hasFlushedUnloadRef.current = false;
      }
    };

    const onUnloadOrRefresh = () => {
      if (hasFlushedUnloadRef.current) return;
      if (
        hasOpenMicHardware() ||
        activeServerSessionStartedRef.current ||
        callElapsedSecondsRef.current > 0 ||
        hasUnsyncedStateRef.current
      ) {
        stopAllAudioPipeline({ isUnloading: true });
        return;
      }
      if (!stateHydratedRef.current) return;
      persistLocalSnapshot();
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
  }, [
    dispatchVoiceEvent,
    flushBufferedUserState,
    persistLocalSnapshot,
    releaseActiveMicStream,
    stopAllAudioPipeline,
    stopFallbackAudio,
  ]);

  // Active call state keeps Stop & Mute/Resume visible; billing only runs while voice session is genuinely working
  const isMicActive =
    isActiveRef.current &&
    status !== 'idle' &&
    status !== 'stopped' &&
    status !== 'error';

  const isMicBillingActive =
    isActiveRef.current &&
    (status === 'listening' ||
      status === 'thinking' ||
      status === 'processing' ||
      status === 'speaking' ||
      (status === 'manual_fallback' && (fallbackRecording || inFlightVoiceTurnRef.current)));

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

  const displayedTotalSeconds = balance.totalSecondsRemaining;

  useEffect(() => {
    if (!balanceLoaded || displayedTotalSeconds > 0) return;
    if (!isActiveRef.current) return;

    stopAllAudioPipeline();
    setAutoCheckoutPackageId(null);
    setStarsModalOpen(true);
  }, [balanceLoaded, displayedTotalSeconds, stopAllAudioPipeline]);

  // Automatically disconnect microphone if user remains silent for more than 30 seconds while listening
  useEffect(() => {
    if (!isMicBillingActive) {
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
        showMicPermissionToast(
          'Microphone paused after 30s of silence — tap Mic to continue.'
        );
      }
    }, 500);

    return () => window.clearInterval(silenceCheckInterval);
  }, [isMicBillingActive, showMicPermissionToast, stopAllAudioPipeline]);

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
      if (Array.isArray(data.memories) && data.memories.length > 0) {
        memoriesRef.current = data.memories as MemoryFact[];
        setMemories(data.memories as MemoryFact[]);
      }
      if (Array.isArray(data.payments) && data.payments.length > 0) {
        const nextPayments = data.payments as PaymentHistoryItem[];
        paymentsRef.current = nextPayments;
        setPayments(nextPayments);
        if (!Array.isArray(data.purchase_history)) {
          const derived = toPurchaseLedgerItems(nextPayments);
          purchaseHistoryRef.current = derived;
          setPurchaseHistory(derived);
        }
      }
      if (Array.isArray(data.purchase_history)) {
        const ph = data.purchase_history as PurchaseLedgerItem[];
        purchaseHistoryRef.current = ph;
        setPurchaseHistory(ph);
      }
      if (Array.isArray(data.minuteLedger) && data.minuteLedger.length > 0) {
        minuteLedgerRef.current = data.minuteLedger as MinuteLedgerItem[];
        setMinuteLedger(data.minuteLedger as MinuteLedgerItem[]);
      } else if (Array.isArray(data.balanceHistory) && data.balanceHistory.length > 0) {
        minuteLedgerRef.current = data.balanceHistory as MinuteLedgerItem[];
        setMinuteLedger(data.balanceHistory as MinuteLedgerItem[]);
      }
    } catch {
      // ignore
    }
  }, []);

  const playServerAudioBase64 = useCallback(
    async (
      audioBase64: string,
      mimeType?: string | null,
      shouldContinue?: () => boolean,
      onProgress?: (progress: number) => void
    ): Promise<boolean> => {
      if (!audioBase64 || (shouldContinue && !shouldContinue())) {
        return false;
      }
      try {
        stopFallbackAudio();
        speechSyncRef.current.setExternalSpeaking(true);
        const resolvedMime = mimeType || 'audio/wav';
        const binary = window.atob(audioBase64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) {
          bytes[i] = binary.charCodeAt(i);
        }
        const blob = new Blob([bytes], { type: resolvedMime });
        const blobUrl = URL.createObjectURL(blob);
        fallbackAudioObjectUrlRef.current = blobUrl;

        const sharedEl = getSharedFallbackAudioElement();
        if (sharedEl) {
          fallbackAudioRef.current = sharedEl;
          try {
            sharedEl.removeAttribute('data-unlocking');
            sharedEl.muted = false;
            sharedEl.volume = 1;
            sharedEl.preload = 'auto';
            sharedEl.src = blobUrl;
            await new Promise<void>((resolve, reject) => {
              let settled = false;
              const safetyTimer = window.setTimeout(() => {
                if (!settled) {
                  settled = true;
                  onProgress?.(1);
                  resolve();
                }
              }, 22000);
              const done = (err?: unknown) => {
                if (settled) return;
                settled = true;
                window.clearTimeout(safetyTimer);
                sharedEl.ontimeupdate = null;
                if (err) reject(err);
                else {
                  onProgress?.(1);
                  resolve();
                }
              };
              sharedEl.ontimeupdate = () => {
                if (!settled && sharedEl.duration > 0 && Number.isFinite(sharedEl.duration)) {
                  onProgress?.(Math.min(1, Math.max(0, sharedEl.currentTime / sharedEl.duration)));
                }
              };
              sharedEl.onended = () => done();
              sharedEl.onerror = () => done(new Error('Audio element playback failed'));
              const playPromise = sharedEl.play();
              if (playPromise && typeof playPromise.then === 'function') {
                playPromise.catch(done);
              }
            });
            return true;
          } catch {
            sharedEl.ontimeupdate = null;
            // Fall through to AudioContext buffer decoding below (WebView fallback)
          }
        }

        // Secondary fallback: decode WAV/audio bytes through the tap-unlocked AudioContext
        const ctx = getSharedAudioContext();
        if (!ctx || (shouldContinue && !shouldContinue())) {
          return false;
        }
        if (ctx.state === 'suspended') {
          await ctx.resume().catch(() => {});
        }
        if (ctx.state !== 'running') {
          return false;
        }
        const audioBuffer = await ctx.decodeAudioData(bytes.buffer.slice(0));
        if (shouldContinue && !shouldContinue()) {
          return false;
        }
        await new Promise<void>((resolve) => {
          let settled = false;
          const totalMs = Math.max(400, Math.ceil(audioBuffer.duration * 1000));
          const startedAt = Date.now();
          const progressTimer = onProgress
            ? window.setInterval(() => {
                if (settled) return;
                onProgress(Math.min(0.98, (Date.now() - startedAt) / totalMs));
              }, 120)
            : null;
          const safetyTimer = window.setTimeout(() => {
            if (!settled) {
              settled = true;
              if (progressTimer !== null) window.clearInterval(progressTimer);
              onProgress?.(1);
              resolve();
            }
          }, Math.min(25000, totalMs + 1500));
          const source = ctx.createBufferSource();
          source.buffer = audioBuffer;
          source.connect(ctx.destination);
          fallbackAudioBufferSourceRef.current = source;
          source.onended = () => {
            if (!settled) {
              settled = true;
              window.clearTimeout(safetyTimer);
              if (progressTimer !== null) window.clearInterval(progressTimer);
              onProgress?.(1);
              resolve();
            }
          };
          source.start(0);
        });
        return true;
      } catch {
        return false;
      } finally {
        speechSyncRef.current.setExternalSpeaking(false);
        stopFallbackAudio();
      }
    },
    [stopFallbackAudio]
  );

  const tryPlayServerTtsFallback = useCallback(
    async (
      text: string,
      language: string,
      emotion?: string | null,
      shouldContinue?: () => boolean,
      onProgress?: (progress: number) => void
    ): Promise<boolean> => {
      const { userId, telegramUserId, tgInitData, sessionToken } = identityRef.current;
      if (!sessionToken && !tgInitData && !telegramUserId) {
        return false;
      }
      try {
        const res = await fetch('/api/tts', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(sessionToken ? { 'x-nova-session': sessionToken } : {}),
          },
          signal: AbortSignal.timeout(8500),
          body: JSON.stringify({
            userId,
            telegram_user_id: telegramUserId,
            tgInitData,
            text,
            language: resolveStrictTtsLanguageFromText(text),
            emotion: emotion || undefined,
            voiceName: NOVA_TENDER_VOICE_NAME,
          }),
        });
        if (!res.ok) {
          setSubtitleTtsError(`Voice synthesis unavailable (HTTP ${res.status})`);
          return false;
        }
        const data = (await res.json().catch(() => null)) as {
          audioBase64?: string;
          mimeType?: string;
        } | null;
        if (!data?.audioBase64 || (shouldContinue && !shouldContinue())) {
          return false;
        }
        return await playServerAudioBase64(data.audioBase64, data.mimeType, shouldContinue, onProgress);
      } catch {
        setSubtitleTtsError('Voice synthesis timed out — tap to hear');
        return false;
      }
    },
    [playServerAudioBase64]
  );

  const runTurnRequest = useCallback(
    async (payload: {
      textInput?: string;
      audioBase64?: string;
      audioMimeType?: string;
      imageBase64?: string;
      imageMimeType?: string;
      imagePreviewUrl?: string;
      elapsedSeconds?: number;
      fromVoiceSession?: boolean;
      isChatVoiceNote?: boolean;
      isRegenerate?: boolean;
      customClientHistory?: HistoryMessage[];
      awaitPlayback?: boolean;
    }): Promise<Record<string, any> | null> => {
      if (secondaryEmotionTimerRef.current !== null) {
        window.clearTimeout(secondaryEmotionTimerRef.current);
        secondaryEmotionTimerRef.current = null;
      }

      speechSyncRef.current.cancelSynthesis();
      stopFallbackAudio();

      const { userId, telegramUserId, tgInitData, sessionToken, tzOffsetMinutes } =
        identityRef.current;
      const turnSessionSeq = voiceSessionSeqRef.current;
      const myTurnSeq = ++turnSeqRef.current;
      activeTurnAbortRef.current?.abort();
      const turnAbort = new AbortController();
      activeTurnAbortRef.current = turnAbort;
      const turnTimeoutMs = payload.imageBase64 ? 26000 : 20000;
      const turnTimeoutId = window.setTimeout(() => {
        turnAbort.abort();
      }, turnTimeoutMs);
      const turnLangVersion = practiceLanguageVersionRef.current;
      if (payload.fromVoiceSession) {
        dispatchVoiceEvent({ type: 'RECOGNITION_TRANSCRIPT' });
      }
      const thinkingEmotion = payload.textInput
        ? selectEditorialThinkingEmotion(payload.textInput).id
        : 'readingthoughtfully';
      applyEmotionState(thinkingEmotion);

      const isFirstTurn = historyRef.current.length === 0 && !lockedLanguageRef.current;
      const requestLockedLang = lockedLanguageRef.current || null;
      const activeMode = callLangModeRef.current;
      const detectedLangShort: 'ru' | 'en' | null = payload.fromVoiceSession
        ? payload.textInput
          ? activeMode === 'ru'
            ? 'ru'
            : activeMode === 'en'
              ? 'en'
              : detectShortLangFromText(payload.textInput)
          : activeMode === 'ru'
            ? 'ru'
            : activeMode === 'en'
              ? 'en'
              : null
        : payload.textInput
          ? detectShortLangFromText(payload.textInput)
          : null;
      const detectedUtteranceLang =
        payload.fromVoiceSession && payload.textInput
          ? detectedLangShort === 'ru'
            ? 'ru-RU'
            : detectedLangShort === 'en'
              ? 'en-US'
              : resolveVoiceCallReplyLanguage({
                  userText: payload.textInput,
                  currentLanguage: requestLockedLang,
                  fallbackLanguage:
                    nativeLanguageRef.current ||
                    (typeof navigator !== 'undefined' ? navigator.language : null) ||
                    undefined,
                }).language
          : detectedLangShort === 'ru'
            ? 'ru-RU'
            : detectedLangShort === 'en'
              ? 'en-US'
              : null;
      const fallbackSpeakLang =
        detectedUtteranceLang ||
        requestLockedLang ||
        resolveCallSttLang({
          mode: activeMode,
          lastTranscript: payload.textInput,
          lockedLanguage: requestLockedLang,
          browserLanguage: typeof navigator !== 'undefined' ? navigator.language : null,
        });
      const hintLanguage = detectedUtteranceLang || requestLockedLang || fallbackSpeakLang || undefined;
      // Fast path: request inline server TTS on the SAME /api/chat round-trip whenever
      // voice is active and not explicitly locked to device-only synthesis.
      const shouldGenerateServerVoice =
        Boolean(payload.fromVoiceSession) &&
        balanceRef.current.totalSecondsRemaining > 0 &&
        lockedVoiceEngineRef.current !== 'device';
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
            signal: turnAbort.signal,
            body: JSON.stringify({
              userId,
              telegram_user_id: telegramUserId,
              tgInitData,
              tzOffsetMinutes,
              hintLanguage,
              detectedLang: detectedLangShort || undefined,
              lockedLanguage: detectedUtteranceLang || requestLockedLang,
              practiceLanguage: detectedUtteranceLang || requestLockedLang,
              isFirstTurn,
              isVoiceSession: Boolean(payload.fromVoiceSession),
              isChatVoiceNote: Boolean(payload.isChatVoiceNote),
              isRegenerate: Boolean(payload.isRegenerate),
              personalityArchetype: personalityArchetypeRef.current,
              personalityTraits: personalityTraitsRef.current,
              clientHistory: (payload.customClientHistory ?? historyRef.current).slice(
                -HISTORY_CONTEXT_LIMIT
              ),
              lastTopic: lastTopicRef.current,
              deferPersistence: Boolean(payload.fromVoiceSession),
              generateVoice: shouldGenerateServerVoice,
              textInput: payload.textInput,
              ...(payload.audioBase64
                ? {
                    audioBase64: payload.audioBase64,
                    audioMimeType: payload.audioMimeType || 'audio/webm',
                  }
                : {}),
              ...(payload.imageBase64
                ? {
                    imageBase64: payload.imageBase64,
                    imageMimeType: payload.imageMimeType || 'image/jpeg',
                  }
                : {}),
              elapsedSeconds: payload.fromVoiceSession ? 0 : payload.elapsedSeconds,
            }),
          });
        } catch (fetchErr) {
          if (
            myTurnSeq !== turnSeqRef.current ||
            (fetchErr instanceof DOMException && fetchErr.name === 'AbortError' && turnAbort.signal.aborted && !isActiveRef.current)
          ) {
            refundFailedHeldTurnSeconds();
            return null;
          }
          if (myTurnSeq !== turnSeqRef.current) {
            refundFailedHeldTurnSeconds();
            return null;
          }
          refundFailedHeldTurnSeconds();
          const baseLang = (fallbackSpeakLang || 'en').toLowerCase().split(/[-_]/)[0];
          const fallbackLine =
            baseLang === 'ru'
              ? 'Извини, связь прервалась на секунду. Повтори, пожалуйста?'
              : baseLang === 'uz'
                ? 'Kechirasiz, aloqa bir soniya uzildi. Yana bir bor aytib bering?'
                : 'Sorry, connection glitched for a second. Could you say that again?';
          setSubtitleText(fallbackLine);
          setSubtitleTtsError(fallbackLine);
          showMicPermissionToast(fallbackLine);
          if (
            payload.fromVoiceSession &&
            isActiveRef.current &&
            balanceRef.current.totalSecondsRemaining > 0
          ) {
            if (isSpeechSynthesisSupported()) {
              await speechSyncRef.current
                .speakWithSynthesis(fallbackLine, fallbackSpeakLang, {
                  startTimeoutMs: 1200,
                  maxDurationMs: 5000,
                })
                .catch(() => {});
            }
            dispatchVoiceEvent({ type: 'AI_TURN_FAILED' });
            applyEmotionState('activelistening');
          } else if (!isActiveRef.current) {
            dispatchVoiceEvent({ type: 'STOP_SESSION' });
            applyEmotionState('friendlysmile');
          }
          return null;
        } finally {
          window.clearTimeout(turnTimeoutId);
          if (activeTurnAbortRef.current === turnAbort) {
            activeTurnAbortRef.current = null;
          }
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
          showMicPermissionToast('Daily 430-minute free limit reached — add minutes to continue.');
          return null;
        }

        if (!res.ok || data.ok === false || (typeof data.reply === 'string' && !data.reply.trim() && !data.ignored)) {
          refundFailedHeldTurnSeconds();
          const baseLang = (fallbackSpeakLang || 'en').toLowerCase().split(/[-_]/)[0];
          const fallbackLine =
            res.status === 401
              ? 'Session expired — tap Stop then Mic to reconnect.'
              : typeof data.error === 'string' && data.error.trim()
                ? data.error.trim()
                : baseLang === 'ru'
                  ? 'Извини, не расслышала из-за сбоя сети. Повтори, пожалуйста!'
                  : baseLang === 'uz'
                    ? 'Kechirasiz, tarmoq uzilib qoldi. Yana bir bor aytib bering!'
                    : `AI request failed (${res.status || 'network'}). Please try again.`;
          setSubtitleText(fallbackLine);
          setSubtitleTtsError(fallbackLine);
          showMicPermissionToast(fallbackLine);
          if (
            payload.fromVoiceSession &&
            isActiveRef.current &&
            balanceRef.current.totalSecondsRemaining > 0
          ) {
            if (isSpeechSynthesisSupported()) {
              await speechSyncRef.current
                .speakWithSynthesis(fallbackLine, fallbackSpeakLang, {
                  startTimeoutMs: 1200,
                  maxDurationMs: 5000,
                })
                .catch(() => {});
            }
            dispatchVoiceEvent({ type: 'AI_TURN_FAILED' });
            applyEmotionState('activelistening');
          } else if (!isActiveRef.current) {
            dispatchVoiceEvent({ type: 'STOP_SESSION' });
            applyEmotionState('friendlysmile');
          }
          return null;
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
          return null;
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

      if (myTurnSeq !== turnSeqRef.current) {
        return null;
      }

      if (data.balance) {
        const serverBal = data.balance as BalanceState;
        setBalance((prev) => {
          const next = mergeMonotonicOrCreditedBalance(prev, serverBal);
          balanceRef.current = next;
          return next;
        });
      }
      if (typeof data.lastTopic === 'string' && data.lastTopic) {
        lastTopicRef.current = data.lastTopic;
      }
      // Device-only history rule: append completed turn strictly to local device history
      if (!payload.isRegenerate) {
        const turnTs = Date.now();
        const userLine = (payload.textInput || data.userTranscript || '').trim();
        const assistantLine = (typeof data.reply === 'string' ? data.reply : '').trim();
        const turnLang =
          detectedUtteranceLang ||
          data.lockedLanguage ||
          lockedLanguageRef.current ||
          data.detectedLanguage ||
          (userLine ? (detectShortLangFromText(userLine) === 'ru' ? 'ru-RU' : 'en-US') : '');
        const turnAdditions: HistoryMessage[] = [];
        if (userLine) {
          turnAdditions.push({
            id: turnTs,
            role: 'user',
            content: userLine,
            language: turnLang,
            emotion: inferEmotionFromText(userLine, 'user').id,
            createdAt: turnTs,
          });
        }
        if (assistantLine) {
          turnAdditions.push({
            id: turnTs + 1,
            role: 'assistant',
            content: assistantLine,
            language: data.replyLanguage || turnLang,
            emotion: data.emotionId || inferEmotionFromText(assistantLine, 'assistant').id,
            createdAt: turnTs + 1,
          });
        }
        if (turnAdditions.length > 0) {
          const merged = mergeChatHistoryLocally(
            historyRef.current,
            turnAdditions,
            NOVA_CHAT_INDEXEDDB_MAX_MESSAGES
          );
          historyRef.current = merged;
          setHistory(merged);
          void saveChatMessagesToDb(turnAdditions);
        }
      }
      if (Array.isArray(data.memories) && data.memories.length > 0) {
        memoriesRef.current = data.memories as MemoryFact[];
        setMemories(data.memories as MemoryFact[]);
      }
      if (Array.isArray(data.payments) && data.payments.length > 0) {
        const nextPayments = data.payments as PaymentHistoryItem[];
        paymentsRef.current = nextPayments;
        setPayments(nextPayments);
        if (!Array.isArray(data.purchase_history)) {
          const derived = toPurchaseLedgerItems(nextPayments);
          purchaseHistoryRef.current = derived;
          setPurchaseHistory(derived);
        }
      }
      if (Array.isArray(data.purchase_history)) {
        const ph = data.purchase_history as PurchaseLedgerItem[];
        purchaseHistoryRef.current = ph;
        setPurchaseHistory(ph);
      }
      if (Array.isArray(data.minuteLedger) && data.minuteLedger.length > 0) {
        minuteLedgerRef.current = data.minuteLedger as MinuteLedgerItem[];
        setMinuteLedger(data.minuteLedger as MinuteLedgerItem[]);
      }
      if (data.lockedLanguage && practiceLanguageVersionRef.current === turnLangVersion) {
        const didLangChange = lockedLanguageRef.current !== data.lockedLanguage;
        lockedLanguageRef.current = data.lockedLanguage;
        setLockedLanguage(data.lockedLanguage);
        speechSyncRef.current.setLanguage(data.lockedLanguage);
        hasGreetedRef.current = true;
        if (!nativeLanguageRef.current) {
          const initialNative = data.nativeLanguage || data.detectedLanguage || data.replyLanguage || data.lockedLanguage;
          if (initialNative) {
            nativeLanguageRef.current = initialNative;
            setNativeLanguage(initialNative);
            const id = identityRef.current;
            void fetch('/api/settings', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                ...(id.sessionToken ? { 'x-nova-session': id.sessionToken } : {}),
              },
              body: JSON.stringify({
                userId: id.userId,
                telegram_user_id: id.telegramUserId,
                tgInitData: id.tgInitData,
                nativeLanguage: initialNative,
              }),
            }).catch(() => {});
          }
        }
        if (didLangChange) {
          hasUnsyncedStateRef.current = true;
        }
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

      const replyLang = resolveStrictTtsLanguageFromText(data.reply || '');
      const sttLogLang = toShortVoiceLang(
        detectedUtteranceLang || data.diagnostics?.detectedInputLanguage || replyLang
      );
      const sttLogRaw = (payload.textInput || data.diagnostics?.userText || '').trim().slice(0, 120);
      const llmLogProvider =
        data.diagnostics?.provider === 'groq' || data.provider === 'groq' ? 'groq' : 'gemini';
      const llmLogMs =
        typeof data.diagnostics?.llmLatencyMs === 'number' ? data.diagnostics.llmLatencyMs : 0;
      const replyLogLang = toShortVoiceLang(replyLang);
      setCallDiag({
        sttLang: sttLogLang || 'auto',
        lastTranscript: sttLogRaw.slice(0, 48),
        llmLang: replyLogLang,
        ttsLang: replyLogLang,
        err: speechSyncRef.current.getDiagnostics().lastError || '',
      });
      const recordTurnLog = (voiceLabel: string) => {
        const line = `[STT: ${sttLogLang}, ${sttLogRaw}] -> [LLM: ${llmLogProvider}, ${llmLogMs}ms, ${replyLogLang}] -> [TTS: ${voiceLabel}/${replyLogLang}]`;
        console.info(line);
        setTurnLogs((prev) => [line, ...prev].slice(0, 12));
      };
      if (data.reply) {
        lastAiReplyRef.current = {
          text: data.reply,
          lang: replyLang,
          rate: NOVA_TENDER_VOICE_RATE,
          pitch: NOVA_TENDER_VOICE_PITCH,
          emotionId: resolvedPrimaryId,
        };
        setSubtitleNeedsTapToHear(false);
        setSubtitleTtsError(null);
        setCanReplaySubtitle(true);
        setSubtitleProgress(0);
        setSubtitleText(data.reply);
      }

      const shouldAwaitPlayback = payload.awaitPlayback !== false;
      const shouldSpeakOutLoud =
        Boolean(payload.fromVoiceSession) && balanceRef.current.totalSecondsRemaining > 0;

      if (
        data.reply &&
        shouldSpeakOutLoud &&
        isActiveRef.current &&
        voiceSessionSeqRef.current === turnSessionSeq
      ) {
        dispatchVoiceEvent({ type: 'AI_REPLY_RECEIVED', shouldSpeak: true });

        const playbackPromise = (async () => {
          const canKeepPlaying = () =>
            isActiveRef.current &&
            voiceSessionSeqRef.current === turnSessionSeq &&
            turnSeqRef.current === myTurnSeq;
          const handleSubtitleAndEmotionProgress = (progress: number) => {
            onPlaybackProgress(progress);
            if (voiceSessionSeqRef.current === turnSessionSeq) {
              setSubtitleProgress(progress);
            }
          };
          const lockVoiceEngine = (
            engine: 'server' | 'device',
            options?: { allowOverride?: boolean }
          ) => {
            if (!options?.allowOverride && lockedVoiceEngineRef.current !== null) {
              return;
            }
            lockedVoiceEngineRef.current = engine;
            if (engine === 'server') {
              webViewTtsNeedsServerRef.current = true;
            }
            const prev = loadLockedVoiceProfile();
            saveLockedVoiceProfile({
              engine,
              serverVoiceId: NOVA_TENDER_VOICE_NAME,
              deviceVoiceURI: speechSyncRef.current.getLockedVoiceURI() ?? prev?.deviceVoiceURI ?? null,
              deviceVoiceName: prev?.deviceVoiceName ?? null,
              lang: replyLang,
              rate: NOVA_TENDER_VOICE_RATE,
              pitch: NOVA_TENDER_VOICE_PITCH,
              lockedAt: prev?.lockedAt ?? Date.now(),
            });
          };

          // Unified single voice path: prefer one consistent server Aoede tender voice when available/locked
          if (typeof data.audioBase64 === 'string' && data.audioBase64.length > 0) {
            const playedDirect = await playServerAudioBase64(
              data.audioBase64,
              typeof data.audioMimeType === 'string' ? data.audioMimeType : 'audio/wav',
              canKeepPlaying,
              handleSubtitleAndEmotionProgress
            );
            if (playedDirect && voiceSessionSeqRef.current === turnSessionSeq && turnSeqRef.current === myTurnSeq) {
              recordTurnLog(NOVA_TENDER_VOICE_NAME);
              lockVoiceEngine('server', { allowOverride: true });
              setSubtitleNeedsTapToHear(false);
              setSubtitleTtsError(null);
              return;
            }
          }

          if (lockedVoiceEngineRef.current !== 'device' && canKeepPlaying()) {
            const playedServer = await tryPlayServerTtsFallback(
              data.reply,
              replyLang,
              resolvedPrimaryId,
              canKeepPlaying,
              handleSubtitleAndEmotionProgress
            );
            if (playedServer && voiceSessionSeqRef.current === turnSessionSeq && turnSeqRef.current === myTurnSeq) {
              recordTurnLog(NOVA_TENDER_VOICE_NAME);
              lockVoiceEngine('server', { allowOverride: true });
              setSubtitleNeedsTapToHear(false);
              setSubtitleTtsError(null);
              return;
            }
          }

          // Consistent device voice fallback with locked voiceURI + constant soft tender pitch/rate
          const speakResult = isSpeechSynthesisSupported()
            ? await speechSyncRef.current.speakWithSynthesis(data.reply, replyLang, {
                rate: NOVA_TENDER_VOICE_RATE,
                pitch: NOVA_TENDER_VOICE_PITCH,
                maxDurationMs: 25000,
                startTimeoutMs: 800,
                onStart: () => {
                  if (voiceSessionSeqRef.current === turnSessionSeq) {
                    // Only lock device engine on initial selection; never flip away from an already-locked server voice
                    lockVoiceEngine('device');
                    setSubtitleTtsError(null);
                  }
                },
                onStartTimeout: (errMsg) => {
                  lockVoiceEngine('server', { allowOverride: true });
                  if (voiceSessionSeqRef.current === turnSessionSeq) {
                    setSubtitleTtsError(errMsg);
                  }
                },
                onError: (errMsg) => {
                  if (voiceSessionSeqRef.current === turnSessionSeq) {
                    setSubtitleTtsError(errMsg);
                  }
                },
                onProgress: handleSubtitleAndEmotionProgress,
              })
            : {
                completed: false,
                didStart: false,
                reason: 'unsupported' as const,
                errorMessage: 'No device voice installed',
                resolvedLang: replyLang,
              };
          recordTurnLog(
            'voiceName' in speakResult && speakResult.voiceName
              ? speakResult.voiceName
              : speakResult.didStart
                ? 'device'
                : 'none'
          );

          if (
            !speakResult.completed &&
            speakResult.reason !== 'cancelled' &&
            !data.audioBase64 &&
            lockedVoiceEngineRef.current === 'device' &&
            canKeepPlaying()
          ) {
            const playedFallback = await tryPlayServerTtsFallback(
              data.reply,
              replyLang,
              resolvedPrimaryId,
              canKeepPlaying,
              handleSubtitleAndEmotionProgress
            );
            if (playedFallback && voiceSessionSeqRef.current === turnSessionSeq) {
              lockVoiceEngine('server');
              setSubtitleNeedsTapToHear(false);
              setSubtitleTtsError(null);
              return;
            }
          }

          if (
            (speakResult.reason === 'start-timeout' ||
              speakResult.reason === 'error' ||
              speakResult.reason === 'unsupported') &&
            voiceSessionSeqRef.current === turnSessionSeq
          ) {
            setSubtitleNeedsTapToHear(true);
            if (speakResult.errorMessage) {
              setSubtitleTtsError(speakResult.errorMessage);
            }
          }
        })().finally(() => {
          if (
            isActiveRef.current &&
            voiceSessionSeqRef.current === turnSessionSeq &&
            turnSeqRef.current === myTurnSeq &&
            statusRef.current !== 'muted' &&
            statusRef.current !== 'paused' &&
            statusRef.current !== 'microphone_busy'
          ) {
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
      return data;
    },
    [
      applyEmotionState,
      dispatchVoiceEvent,
      playServerAudioBase64,
      showMicPermissionToast,
      stopAllAudioPipeline,
      stopFallbackAudio,
      tryPlayServerTtsFallback,
    ]
  );

  const startServerBillingSession = useCallback(async (mySeq: number) => {
    if (
      !identityRef.current.sessionToken &&
      !identityRef.current.tgInitData &&
      sessionReadyPromiseRef.current
    ) {
      await sessionReadyPromiseRef.current;
      if (!isActiveRef.current || voiceSessionSeqRef.current !== mySeq) {
        return;
      }
    }

    const { userId, telegramUserId, tgInitData, sessionToken, tzOffsetMinutes } =
      identityRef.current;
    if (sessionToken || tgInitData || telegramUserId) {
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
          stopAllAudioPipeline({ skipServerStop: true });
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
  }, [stopAllAudioPipeline]);

  const startVoiceConversation = useCallback(async () => {
    dismissMicToast();
    if (!canActivateMicrophone(balanceRef.current)) {
      stopAllAudioPipeline({ skipServerStop: true });
      syncStatus('idle');
      setAutoCheckoutPackageId(null);
      setStarsModalOpen(true);
      return;
    }

    // Unlock mobile WebView speechSynthesis + AudioContext synchronously inside user tap gesture
    speechSyncRef.current.unlockAudioOnTap();
    releaseActiveMicStream();
    fallbackRecorderRef.current.cancel();
    setFallbackRecording(false);

    const mySeq = ++voiceSessionSeqRef.current;
    hasFlushedUnloadRef.current = false;
    callElapsedSecondsRef.current = 0;
    activeServerSessionStartedRef.current = false;
    inFlightVoiceTurnRef.current = false;
    isActiveRef.current = true;
    setSubtitleNeedsTapToHear(false);
    silenceTrackerRef.current.reset();
    silenceTrackerRef.current.onVoiceActivity();

    // If browser lacks Web SpeechRecognition, switch cleanly to single-owner Push-to-Talk fallback
    if (!isSpeechRecognitionSupported()) {
      setMicPermission('unsupported');
      if (isMediaRecorderFallbackSupported()) {
        voiceModeRef.current = 'manual_fallback';
        setVoiceInitPhase('fallback_active');
        dispatchVoiceEvent({ type: 'RECOGNITION_UNSUPPORTED' });
        applyEmotionState('warmwelcome');
        showMicPermissionToast(
          'Hands-free speech unavailable here — use Tap to Speak below.'
        );
        void startServerBillingSession(mySeq);
        return;
      }
      stopAllAudioPipeline({ skipServerStop: true });
      syncStatus('idle');
      showMicPermissionToast(
        'Voice recognition is not supported in this browser.'
      );
      return;
    }

    voiceModeRef.current = 'speech_recognition';
    setVoiceInitPhase('streaming');
    syncStatus('listening');
    applyEmotionState('warmwelcome');

    const initialSpeechLang = resolveCallSttLang({
      mode: callLangModeRef.current,
      lockedLanguage: lockedLanguageRef.current,
      browserLanguage: typeof navigator !== 'undefined' ? navigator.language : null,
    });
    setCallDiag((prev) => ({
      ...prev,
      sttLang: initialSpeechLang || 'auto',
      err: '',
    }));

    const pulseAudioActivity = () => {
      dismissMicToast();
      silenceTrackerRef.current.onVoiceActivity();
      setAudioLevel(0.62);
      if (audioPulseTimerRef.current !== null) {
        window.clearTimeout(audioPulseTimerRef.current);
      }
      audioPulseTimerRef.current = window.setTimeout(() => {
        audioPulseTimerRef.current = null;
        if (statusRef.current === 'listening') {
          setAudioLevel(0);
        }
      }, 420);
    };

    // Single microphone owner: SpeechRecognition acquires audio natively without concurrent getUserMedia
    const startedRecognition = speechSyncRef.current.startRecognition({
      lang: initialSpeechLang,
      finalSilenceMs: FAST_END_OF_SPEECH_MS,
      onInterrupt: () => {
        if (!isActiveRef.current || voiceSessionSeqRef.current !== mySeq) return;
        turnSeqRef.current += 1;
        activeTurnAbortRef.current?.abort();
        activeTurnAbortRef.current = null;
        speechSyncRef.current.cancelSynthesis();
        stopFallbackAudio();
        inFlightVoiceTurnRef.current = false;
        dispatchVoiceEvent({ type: 'TTS_COMPLETED' });
        syncStatus('listening');
        applyEmotionState('activelistening');
      },
      onPermissionChange: (perm) => {
        setMicPermission(perm);
      },
      onConflictHint: (info) => {
        if (voiceSessionSeqRef.current !== mySeq || !isActiveRef.current) return;
        showMicPermissionToast(info.message);
        if (info.retrying) {
          dispatchVoiceEvent({ type: 'CONFLICT_RECOVERING' });
          return;
        }
        inFlightVoiceTurnRef.current = false;
        setAudioLevel(0);
        silenceTrackerRef.current.reset();
        dispatchVoiceEvent({ type: 'MIC_BUSY' });
        applyEmotionState(
          getPersonalityArchetypeSpec(personalityArchetypeRef.current).idleEmotion
        );
      },
      onAutoPause: () => {
        if (voiceSessionSeqRef.current !== mySeq || !isActiveRef.current) return;
        inFlightVoiceTurnRef.current = false;
        setAudioLevel(0);
        silenceTrackerRef.current.reset();
        dispatchVoiceEvent({ type: 'PAUSE_MIC' });
        applyEmotionState(
          getPersonalityArchetypeSpec(personalityArchetypeRef.current).idleEmotion
        );
        if (hasUnsyncedStateRef.current || callElapsedSecondsRef.current > 0) {
          void flushBufferedUserState();
        }
        showMicPermissionToast(
          'Microphone paused — tap Resume to retry or switch to Push-to-Talk.'
        );
      },
      onAudioActivity: pulseAudioActivity,
      onInterimTranscript: (interim) => {
        if (!isActiveRef.current || voiceSessionSeqRef.current !== mySeq) return;
        if (
          statusRef.current === 'speaking' ||
          speechSyncRef.current.isSpeaking() ||
          speechSyncRef.current.isPaused()
        ) {
          return;
        }
        if (subtitlesEnabledRef.current && !inFlightVoiceTurnRef.current) {
          setSubtitleNeedsTapToHear(false);
          setSubtitleTtsError(null);
          setCanReplaySubtitle(false);
          setUserSubtitleText(interim);
        }
      },
      onFinalTranscript: (rawTranscript) => {
        if (!isActiveRef.current || voiceSessionSeqRef.current !== mySeq) return;
        if (
          statusRef.current === 'muted' ||
          statusRef.current === 'paused' ||
          statusRef.current === 'microphone_busy' ||
          statusRef.current === 'speaking' ||
          speechSyncRef.current.isSpeaking() ||
          speechSyncRef.current.isPaused()
        ) {
          return;
        }
        if (inFlightVoiceTurnRef.current) return;
        const { valid, cleanText } = sanitizeUserMessage(rawTranscript, {
          maxLength: MAX_VOICE_MESSAGE_LENGTH,
        });
        if (!valid) return;

        const nowMs = Date.now();
        if (
          lastVoiceTranscriptRef.current &&
          lastVoiceTranscriptRef.current.text === cleanText &&
          nowMs - lastVoiceTranscriptRef.current.at < 1500
        ) {
          return;
        }
        lastVoiceTranscriptRef.current = { text: cleanText, at: nowMs };

        // Seamless Auto / RU / EN detection: Cyrillic -> ru-RU, Latin -> en-US (never forced en-US!)
        const activeCallMode = callLangModeRef.current;
        const utteranceLangInfo =
          activeCallMode === 'ru'
            ? { language: 'ru-RU', didSwitch: lockedLanguageRef.current !== 'ru-RU', reason: 'explicit-command' as const }
            : activeCallMode === 'en'
              ? { language: 'en-US', didSwitch: lockedLanguageRef.current !== 'en-US', reason: 'explicit-command' as const }
              : resolveVoiceCallReplyLanguage({
                  userText: cleanText,
                  currentLanguage: lockedLanguageRef.current,
                  fallbackLanguage:
                    nativeLanguageRef.current ||
                    (typeof navigator !== 'undefined' ? navigator.language : null) ||
                    initialSpeechLang,
                });
        const nextSttLang = resolveCallSttLang({
          mode: activeCallMode,
          lastTranscript: cleanText,
          lockedLanguage: utteranceLangInfo.language,
          browserLanguage: typeof navigator !== 'undefined' ? navigator.language : null,
        });
        speechSyncRef.current.setLanguage(nextSttLang);
        setCallDiag((prev) => ({
          ...prev,
          sttLang: nextSttLang || 'auto',
          lastTranscript: cleanText.slice(0, 48),
          err: speechSyncRef.current.getDiagnostics().lastError || '',
        }));
        console.info('[NOVA VOICE] heard', {
          lang: utteranceLangInfo.language,
          sttLang: nextSttLang || 'auto',
          reason: utteranceLangInfo.reason,
          text: cleanText,
        });

        setUserSubtitleText(cleanText);
        speechSyncRef.current.pauseRecognition('THINKING');
        inFlightVoiceTurnRef.current = true;
        setAudioLevel(0);
        syncStatus('thinking');
        const expectedTurnSeqAfterStart = turnSeqRef.current + 1;

        void (async () => {
          try {
            if (
              !identityRef.current.sessionToken &&
              !identityRef.current.tgInitData &&
              sessionReadyPromiseRef.current
            ) {
              await sessionReadyPromiseRef.current;
            }
            if (!isActiveRef.current || voiceSessionSeqRef.current !== mySeq) return;
            await runTurnRequest({
              textInput: cleanText,
              fromVoiceSession: true,
              awaitPlayback: true,
            });
          } catch {
            if (turnSeqRef.current === expectedTurnSeqAfterStart) {
              showMicPermissionToast('Voice turn failed — please try speaking again.');
            }
          } finally {
            if (turnSeqRef.current <= expectedTurnSeqAfterStart) {
              inFlightVoiceTurnRef.current = false;
              if (
                isActiveRef.current &&
                voiceSessionSeqRef.current === mySeq &&
                balanceRef.current.totalSecondsRemaining > 0 &&
                statusRef.current !== 'muted' &&
                statusRef.current !== 'paused' &&
                statusRef.current !== 'microphone_busy'
              ) {
                silenceTrackerRef.current.onVoiceActivity();
                if (voiceModeRef.current === 'manual_fallback') {
                  syncStatus('manual_fallback');
                } else {
                  syncStatus('listening');
                  applyEmotionState('activelistening');
                  speechSyncRef.current.resumeRecognition(
                    resolveCallSttLang({
                      mode: callLangModeRef.current,
                      lastTranscript: cleanText,
                      lockedLanguage: lockedLanguageRef.current || utteranceLangInfo.language,
                      browserLanguage: typeof navigator !== 'undefined' ? navigator.language : null,
                    })
                  );
                }
              }
            }
          }
        })();
      },
      onError: (code) => {
        if (voiceSessionSeqRef.current !== mySeq) return;
        if (code === 'unsupported') {
          setMicPermission('unsupported');
          if (isMediaRecorderFallbackSupported() && isActiveRef.current) {
            voiceModeRef.current = 'manual_fallback';
            dispatchVoiceEvent({ type: 'RECOGNITION_UNSUPPORTED' });
            showMicPermissionToast('Switched to Push-to-Talk — tap button below to speak.');
            return;
          }
          stopAllAudioPipeline({ skipServerStop: true });
          showMicPermissionToast(
            'Voice recognition is not supported in this browser.'
          );
          return;
        }
        if (code === 'not-allowed') {
          setMicPermission('denied');
        }
        inFlightVoiceTurnRef.current = false;
        setAudioLevel(0);
        silenceTrackerRef.current.reset();
        if (isActiveRef.current && statusRef.current !== 'paused' && statusRef.current !== 'muted') {
          dispatchVoiceEvent({ type: 'MIC_BUSY' });
          applyEmotionState(
            getPersonalityArchetypeSpec(personalityArchetypeRef.current).idleEmotion
          );
        }
        showMicPermissionToast(
          code === 'telegram-recording'
            ? 'Microphone busy in Telegram — tap Retry or Push-to-Talk.'
            : code === 'not-allowed'
              ? 'Microphone access needed — allow mic access and tap Retry.'
              : code === 'network'
                ? 'Voice network interrupted — tap Retry to continue.'
                : 'Microphone paused — tap Retry or Push-to-Talk.'
        );
      },
    });

    if (!startedRecognition && !isActiveRef.current) {
      releaseActiveMicStream();
      return;
    }

    await startServerBillingSession(mySeq);
  }, [
    applyEmotionState,
    dismissMicToast,
    dispatchVoiceEvent,
    flushBufferedUserState,
    releaseActiveMicStream,
    runTurnRequest,
    showMicPermissionToast,
    startServerBillingSession,
    stopAllAudioPipeline,
    syncStatus,
  ]);

  const handleEnterFallback = useCallback(() => {
    if (!isActiveRef.current) return;
    dismissMicToast();
    speechSyncRef.current.stopRecognition();
    speechSyncRef.current.cancelSynthesis();
    stopFallbackAudio();
    releaseActiveMicStream();
    voiceModeRef.current = 'manual_fallback';
    inFlightVoiceTurnRef.current = false;
    setFallbackRecording(false);
    setVoiceInitPhase('fallback_active');
    dispatchVoiceEvent({ type: 'ENTER_MANUAL_FALLBACK' });
    applyEmotionState('activelistening');
  }, [applyEmotionState, dismissMicToast, dispatchVoiceEvent, releaseActiveMicStream, stopFallbackAudio]);

  const handleRetryVoice = useCallback(() => {
    dismissMicToast();
    fallbackRecorderRef.current.cancel();
    setFallbackRecording(false);
    releaseActiveMicStream();
    if (!isActiveRef.current) {
      void startVoiceConversation();
      return;
    }
    voiceModeRef.current = 'speech_recognition';
    if (isSpeechRecognitionSupported() && speechSyncRef.current.getSessionState().hasRecognitionInstance) {
      silenceTrackerRef.current.reset();
      silenceTrackerRef.current.onVoiceActivity();
      dispatchVoiceEvent({
        type: 'RESUME_MIC',
        totalSecondsRemaining: balanceRef.current.totalSecondsRemaining,
      });
      applyEmotionState('activelistening');
      speechSyncRef.current.resumeRecognition(
        lockedLanguageRef.current ||
          resolveInitialSpeechHintLang({
            nativeLanguage: nativeLanguageRef.current,
            browserLanguage: typeof navigator !== 'undefined' ? navigator.language : null,
            historyCount: historyRef.current.length,
          })
      );
      return;
    }
    void startVoiceConversation();
  }, [
    applyEmotionState,
    dismissMicToast,
    dispatchVoiceEvent,
    releaseActiveMicStream,
    startVoiceConversation,
  ]);

  const handleFallbackRecordToggle = useCallback(async () => {
    if (!isActiveRef.current || inFlightVoiceTurnRef.current) return;
    speechSyncRef.current.unlockAudioOnTap();
    dismissMicToast();

    if (fallbackRecorderRef.current.isRecording()) {
      setFallbackRecording(false);
      syncStatus('processing');
      const mySeq = voiceSessionSeqRef.current;
      const clip = await fallbackRecorderRef.current.stopRecording();
      if (!clip || !isActiveRef.current || voiceSessionSeqRef.current !== mySeq) {
        if (isActiveRef.current && voiceSessionSeqRef.current === mySeq) {
          syncStatus('manual_fallback');
        }
        return;
      }

      inFlightVoiceTurnRef.current = true;
      try {
        const { userId, telegramUserId, tgInitData, sessionToken } = identityRef.current;
        const langHint =
          lockedLanguageRef.current ||
          resolveInitialSpeechHintLang({
            nativeLanguage: nativeLanguageRef.current,
            browserLanguage: typeof navigator !== 'undefined' ? navigator.language : null,
            historyCount: historyRef.current.length,
          });
        const sttRes = await fetch('/api/stt', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(sessionToken ? { 'x-nova-session': sessionToken } : {}),
          },
          signal: AbortSignal.timeout(12000),
          body: JSON.stringify({
            userId,
            telegram_user_id: telegramUserId,
            tgInitData,
            audioBase64: clip.base64,
            mimeType: clip.mimeType,
            languageHint: langHint,
          }),
        });
        const sttData = (await sttRes.json().catch(() => ({}))) as {
          ok?: boolean;
          transcript?: string;
        };
        const { valid, cleanText } = sanitizeUserMessage(sttData.transcript || '');
        if (!sttRes.ok || !valid) {
          showMicPermissionToast('Could not hear clearly — tap to speak again.');
          return;
        }
        await runTurnRequest({
          textInput: cleanText,
          fromVoiceSession: true,
          awaitPlayback: true,
        });
      } catch {
        showMicPermissionToast('Voice upload hiccup — tap to speak again.');
      } finally {
        inFlightVoiceTurnRef.current = false;
        if (
          isActiveRef.current &&
          voiceSessionSeqRef.current === mySeq &&
          balanceRef.current.totalSecondsRemaining > 0
        ) {
          syncStatus('manual_fallback');
          applyEmotionState('activelistening');
        }
      }
      return;
    }

    speechSyncRef.current.cancelSynthesis();
    stopFallbackAudio();
    speechSyncRef.current.stopRecognition();
    const started = await fallbackRecorderRef.current.startRecording({
      onAutoStop: () => {
        setFallbackRecording(false);
      },
      onError: (errCode) => {
        setFallbackRecording(false);
        showMicPermissionToast(
          errCode === 'not-allowed'
            ? 'Microphone permission denied — allow mic access and tap Retry.'
            : 'Microphone busy — tap again in a second.'
        );
      },
    });
    if (started) {
      setFallbackRecording(true);
      silenceTrackerRef.current.onVoiceActivity();
    }
  }, [
    applyEmotionState,
    dismissMicToast,
    runTurnRequest,
    showMicPermissionToast,
    stopFallbackAudio,
    syncStatus,
  ]);

  const handleToggleMute = useCallback(() => {
    if (!isActiveRef.current) return;
    const cur = statusRef.current;
    if (cur === 'muted' || cur === 'paused' || cur === 'microphone_busy') {
      if (balanceRef.current.totalSecondsRemaining <= 0) {
        stopAllAudioPipeline();
        setAutoCheckoutPackageId(null);
        setStarsModalOpen(true);
        return;
      }
      speechSyncRef.current.unlockAudioOnTap();
      dismissMicToast();
      releaseActiveMicStream();
      silenceTrackerRef.current.reset();
      silenceTrackerRef.current.onVoiceActivity();
      dispatchVoiceEvent({
        type: cur === 'muted' ? 'UNMUTE_MIC' : 'RESUME_MIC',
        totalSecondsRemaining: balanceRef.current.totalSecondsRemaining,
      });
      applyEmotionState('activelistening');
      speechSyncRef.current.resumeRecognition(
        lockedLanguageRef.current ||
          resolveInitialSpeechHintLang({
            nativeLanguage: nativeLanguageRef.current,
            browserLanguage: typeof navigator !== 'undefined' ? navigator.language : null,
            historyCount: historyRef.current.length,
          })
      );
      return;
    }

    inFlightVoiceTurnRef.current = false;
    fallbackRecorderRef.current.cancel();
    setFallbackRecording(false);
    speechSyncRef.current.pauseRecognition('MUTED');
    speechSyncRef.current.cancelSynthesis();
    stopFallbackAudio();
    releaseActiveMicStream();
    setAudioLevel(0);
    silenceTrackerRef.current.reset();
    dispatchVoiceEvent({ type: 'MUTE_MIC' });
    applyEmotionState(getPersonalityArchetypeSpec(personalityArchetypeRef.current).idleEmotion);
    if (hasUnsyncedStateRef.current || callElapsedSecondsRef.current > 0) {
      void flushBufferedUserState();
    }
  }, [
    applyEmotionState,
    dismissMicToast,
    dispatchVoiceEvent,
    flushBufferedUserState,
    releaseActiveMicStream,
    stopAllAudioPipeline,
    stopFallbackAudio,
  ]);

  const handleToggleMic = useCallback(() => {
    if (!balanceLoaded || !stateHydratedRef.current) return;
    if (isMicActive || isActiveRef.current) {
      stopAllAudioPipeline();
    } else if (!canActivateMicrophone(balanceRef.current)) {
      stopAllAudioPipeline();
      syncStatus('idle');
      setAutoCheckoutPackageId(null);
      setStarsModalOpen(true);
    } else if (statusRef.current === 'speaking') {
      speechSyncRef.current.cancelSynthesis();
      setAudioLevel(0);
      syncStatus('idle');
      applyEmotionState(getPersonalityArchetypeSpec(personalityArchetypeRef.current).idleEmotion);
    } else {
      speechSyncRef.current.unlockAudioOnTap();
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

  const handleReplaySubtitle = useCallback(async () => {
    const replyText = lastAiReplyRef.current?.text || subtitleText.trim();
    if (!replyText) return;

    const replayLang = resolveStrictTtsLanguageFromText(replyText);
    const replayEmotionId =
      lastAiReplyRef.current?.emotionId || currentEmotionRef.current;
    // Keep locked tender 18yo voice pitch and rate constant even on replay
    const rate = NOVA_TENDER_VOICE_RATE;
    const pitch = NOVA_TENDER_VOICE_PITCH;

    const mySeq = voiceSessionSeqRef.current;
    const wasInCall = isActiveRef.current;
    const wasMutedOrPaused =
      statusRef.current === 'muted' || statusRef.current === 'paused';

    setSubtitleNeedsTapToHear(false);
    setSubtitleTtsError(null);
    setSubtitleProgress(0);
    speechSyncRef.current.unlockAudioOnTap();
    stopFallbackAudio();

    if (wasInCall && !wasMutedOrPaused) {
      speechSyncRef.current.pauseRecognition();
      dispatchVoiceEvent({ type: 'AI_REPLY_RECEIVED', shouldSpeak: true });
    } else if (!wasInCall) {
      syncStatus('speaking');
    }

    const onReplayProgress = (progress: number) => {
      if (voiceSessionSeqRef.current === mySeq) {
        setSubtitleProgress(progress);
      }
    };

    let played = false;
    if (lockedVoiceEngineRef.current !== 'device') {
      played = await tryPlayServerTtsFallback(
        replyText,
        replayLang,
        replayEmotionId,
        () => voiceSessionSeqRef.current === mySeq,
        onReplayProgress
      );
    }

    if (!played) {
      const res = isSpeechSynthesisSupported()
        ? await speechSyncRef.current.speakWithSynthesis(replyText, replayLang, {
            rate,
            pitch,
            maxDurationMs: 25000,
            startTimeoutMs: 800,
            onProgress: onReplayProgress,
          })
        : {
            completed: false,
            didStart: false,
            reason: 'unsupported' as const,
            errorMessage: 'No device voice installed',
          };

      if (!res.completed && res.reason !== 'cancelled') {
        setSubtitleNeedsTapToHear(true);
        setSubtitleTtsError(res.errorMessage || 'TTS unavailable');
      }
    }

    if (
      wasInCall &&
      isActiveRef.current &&
      voiceSessionSeqRef.current === mySeq &&
      !wasMutedOrPaused &&
      statusRef.current !== 'muted' &&
      statusRef.current !== 'paused' &&
      statusRef.current !== 'microphone_busy'
    ) {
      dispatchVoiceEvent({ type: 'TTS_COMPLETED' });
      applyEmotionState('activelistening');
      if (voiceModeRef.current === 'speech_recognition') {
        speechSyncRef.current.resumeRecognition(
          resolveCallSttLang({
            mode: callLangModeRef.current,
            lockedLanguage: lockedLanguageRef.current,
            browserLanguage: typeof navigator !== 'undefined' ? navigator.language : null,
          })
        );
      }
    } else if (!isActiveRef.current) {
      syncStatus('idle');
    }
  }, [
    applyEmotionState,
    dispatchVoiceEvent,
    stopFallbackAudio,
    subtitleText,
    syncStatus,
    tryPlayServerTtsFallback,
  ]);

  const mode: NovaMode = resolveNovaMode(balance);
  const timeExhausted = balanceLoaded && mode === 'TEXT_ONLY';

  const startChatCooldown = useCallback((seconds = 2) => {
    if (chatCooldownTimerRef.current !== null) {
      window.clearInterval(chatCooldownTimerRef.current);
      chatCooldownTimerRef.current = null;
    }
    let remaining = Math.max(0, Math.floor(seconds));
    setChatCooldownSec(remaining);
    if (remaining <= 0) return;
    chatCooldownTimerRef.current = window.setInterval(() => {
      remaining -= 1;
      if (remaining <= 0) {
        if (chatCooldownTimerRef.current !== null) {
          window.clearInterval(chatCooldownTimerRef.current);
          chatCooldownTimerRef.current = null;
        }
        setChatCooldownSec(0);
      } else {
        setChatCooldownSec(remaining);
      }
    }, 1000);
  }, []);

  useEffect(() => {
    return () => {
      if (chatCooldownTimerRef.current !== null) {
        window.clearInterval(chatCooldownTimerRef.current);
        chatCooldownTimerRef.current = null;
      }
    };
  }, []);

  const handleSendChatMessage = useCallback(
    async (rawText: string): Promise<boolean> => {
      const clean = rawText.trim();
      if (!clean || chatSending || chatCooldownSec > 0) return false;
      setChatSending(true);
      setChatError(null);
      const turnTs = Date.now();
      const userMsgLang = resolveStrictTtsLanguageFromText(clean);
      const userEntry: HistoryMessage = {
        id: turnTs,
        role: 'user',
        content: clean,
        language: userMsgLang,
        emotion: inferEmotionFromText(clean, 'user').id,
        createdAt: turnTs,
      };
      const optimisticHistory = mergeChatHistoryLocally(
        historyRef.current,
        [userEntry],
        NOVA_CHAT_INDEXEDDB_MAX_MESSAGES
      );
      historyRef.current = optimisticHistory;
      setHistory(optimisticHistory);
      void saveChatMessagesToDb([userEntry]);

      try {
        const { userId, telegramUserId, tgInitData, sessionToken, tzOffsetMinutes } =
          identityRef.current;
        const contextHistory = historyRef.current.slice(-CHAT_HISTORY_CONTEXT_LIMIT);
        const t0 = Date.now();
        const res = await fetch('/api/chat', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(sessionToken ? { 'x-nova-session': sessionToken } : {}),
          },
          body: JSON.stringify({
            userId,
            telegram_user_id: telegramUserId,
            tgInitData,
            tzOffsetMinutes,
            textInput: clean,
            lockedLanguage: userMsgLang,
            nativeLanguage: nativeLanguageRef.current,
            personalityArchetype: personalityArchetypeRef.current,
            personalityTraits: personalityTraitsRef.current,
            clientHistory: contextHistory.slice(0, -1),
            generateVoice: false,
            isVoiceSession: false,
            isChatDrawer: true,
            lastTopic: lastTopicRef.current,
          }),
        });
        const data = (await res.json().catch(() => null)) as {
          ok?: boolean;
          reply?: string;
          replyLanguage?: string;
          emotionId?: string;
          error?: string;
          diagnostics?: {
            providerUsed?: string;
            llmLatencyMs?: number;
            turnLogLine?: string;
          };
          balance?: BalanceState;
          memories?: MemoryFact[];
        } | null;

        if (!res.ok || data?.ok === false || !data?.reply) {
          const errText =
            data?.error ||
            (userMsgLang === 'ru-RU'
              ? 'Не удалось получить ответ. Попробуйте ещё раз.'
              : 'Could not reach NOVA right now. Please try again.');
          setChatError(errText);
          startChatCooldown(2);
          return false;
        }

        const assistantTs = Math.max(turnTs + 1, Date.now());
        const replyLang = resolveStrictTtsLanguageFromText(data.reply);
        const assistantEntry: HistoryMessage = {
          id: assistantTs,
          role: 'assistant',
          content: data.reply,
          language: data.replyLanguage || replyLang,
          emotion: data.emotionId || inferEmotionFromText(data.reply, 'assistant').id,
          createdAt: assistantTs,
        };
        const merged = mergeChatHistoryLocally(
          historyRef.current,
          [assistantEntry],
          NOVA_CHAT_INDEXEDDB_MAX_MESSAGES
        );
        historyRef.current = merged;
        setHistory(merged);
        void saveChatMessagesToDb([assistantEntry]);
        if (data.balance) {
          balanceRef.current = data.balance;
          setBalance(data.balance);
        }
        if (Array.isArray(data.memories) && data.memories.length > 0) {
          memoriesRef.current = data.memories;
          setMemories(data.memories);
        }
        lockedLanguageRef.current = replyLang;
        setLockedLanguage(replyLang);
        persistLocalSnapshot();

        const providerUsed = data.diagnostics?.providerUsed || 'gemini';
        const latencyMs =
          typeof data.diagnostics?.llmLatencyMs === 'number'
            ? data.diagnostics.llmLatencyMs
            : Date.now() - t0;
        const detectedLang = toShortVoiceLang(replyLang);
        console.info('[NOVA Chat Turn]', { providerUsed, latencyMs, detectedLang });
        if (data.diagnostics?.turnLogLine) {
          setTurnLogs((prev) => [...prev.slice(-11), data.diagnostics!.turnLogLine!]);
        }

        startChatCooldown(2);
        return true;
      } catch {
        setChatError(
          userMsgLang === 'ru-RU'
            ? 'Проблема со связью. Попробуйте ещё раз.'
            : 'Connection issue. Please try again.'
        );
        startChatCooldown(2);
        return false;
      } finally {
        setChatSending(false);
      }
    },
    [chatCooldownSec, chatSending, persistLocalSnapshot, startChatCooldown]
  );

  const handleClearDeviceHistory = useCallback(() => {
    cancelChatMessageTts();
    historyRef.current = [];
    setHistory([]);
    lastTopicRef.current = null;
    void clearChatMessagesInDb();
    persistLocalSnapshot();
  }, [persistLocalSnapshot]);

  const handlePaymentConfirmed = useCallback(
    (
      nextBalance: BalanceState,
      _nextHistory?: HistoryMessage[],
      nextPayments?: PaymentHistoryItem[],
      nextMinuteLedger?: MinuteLedgerItem[]
    ) => {
      balanceRef.current = nextBalance;
      setBalance(nextBalance);
      if (Array.isArray(nextPayments) && nextPayments.length > 0) {
        paymentsRef.current = nextPayments;
        setPayments(nextPayments);
        const derived = toPurchaseLedgerItems(nextPayments);
        purchaseHistoryRef.current = derived;
        setPurchaseHistory(derived);
      }
      if (Array.isArray(nextMinuteLedger) && nextMinuteLedger.length > 0) {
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
      data-mic-permission={micPermission}
      data-audio-nodes="web-speech"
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
        totalSecondsRemaining={displayedTotalSeconds}
        freeSecondsRemaining={balance.freeSecondsRemaining}
        paidSecondsRemaining={balance.paidSecondsRemaining}
        dailyFreeMinutes={balance.dailyFreeMinutes}
        nextFreeResetAt={balance.nextFreeResetAt}
        isMicActive={isMicActive}
        isLoadingBalance={!balanceLoaded}
        onDailyResetReached={() => void refreshHistoryFromServer()}
        onOpenHistory={() => setHistoryDrawerOpen(true)}
        onOpenBuyModal={() => {
          setAutoCheckoutPackageId(null);
          setStarsModalOpen(true);
        }}
      />

      {/* Explicit Auto / RU / EN voice language switcher + compact call diagnostics bar */}
      <div className="fixed top-[max(4.6rem,calc(env(safe-area-inset-top)+4.1rem))] left-4 sm:left-6 z-20 flex flex-col items-start gap-1.5 pointer-events-none">
        <div
          role="group"
          aria-label="Voice language mode"
          data-testid="call-lang-switcher"
          className="pointer-events-auto inline-flex items-center rounded-full bg-black/58 backdrop-blur-xl border border-white/15 p-0.5 shadow-[0_6px_20px_rgba(0,0,0,0.45)]"
        >
          {(['auto', 'ru', 'en'] as const).map((m) => {
            const active = callLangMode === m;
            const label = m === 'auto' ? 'Auto' : m.toUpperCase();
            return (
              <button
                key={m}
                type="button"
                data-testid={`call-lang-btn-${m}`}
                aria-pressed={active}
                onClick={() => {
                  callLangModeRef.current = m;
                  setCallLangMode(m);
                  const nextLang = resolveCallSttLang({
                    mode: m,
                    lastTranscript: callDiag.lastTranscript,
                    lockedLanguage: m === 'ru' ? 'ru-RU' : m === 'en' ? 'en-US' : lockedLanguageRef.current,
                    browserLanguage: typeof navigator !== 'undefined' ? navigator.language : null,
                  });
                  if (m === 'ru') {
                    lockedLanguageRef.current = 'ru-RU';
                    setLockedLanguage('ru-RU');
                  } else if (m === 'en') {
                    lockedLanguageRef.current = 'en-US';
                    setLockedLanguage('en-US');
                  }
                  speechSyncRef.current.setLanguage(nextLang);
                  setCallDiag((prev) => ({ ...prev, sttLang: nextLang || 'auto', err: '' }));
                  if (isActiveRef.current && statusRef.current === 'listening') {
                    speechSyncRef.current.pauseRecognition('RECOVERING');
                    window.setTimeout(() => {
                      if (isActiveRef.current && statusRef.current === 'listening') {
                        speechSyncRef.current.resumeRecognition(nextLang);
                      }
                    }, 180);
                  }
                }}
                className={`min-h-[30px] px-2.5 rounded-full text-[11px] font-semibold tracking-wide transition-all cursor-pointer ${
                  active
                    ? 'bg-cyan-400/25 text-cyan-100 border border-cyan-300/40'
                    : 'text-white/65 hover:text-white border border-transparent'
                }`}
              >
                {label}
              </button>
            );
          })}
        </div>

        {(isMicActive || callDiag.lastTranscript || callDiag.err) && (
          <div
            data-testid="call-diagnostics-bar"
            className="pointer-events-none max-w-[min(92vw,420px)] px-2.5 py-1 rounded-lg bg-black/55 backdrop-blur-md border border-white/10 font-mono text-[10px] leading-tight text-white/75 truncate shadow-[0_4px_14px_rgba(0,0,0,0.4)]"
          >
            <span>{callDiag.sttLang || 'auto'}</span>
            <span className="text-white/35"> | </span>
            <span className="text-white/90">{callDiag.lastTranscript || '-'}</span>
            <span className="text-white/35"> | </span>
            <span className="text-cyan-200">{callDiag.llmLang || '-'}</span>
            <span className="text-white/35"> | </span>
            <span className="text-emerald-200">{callDiag.ttsLang || '-'}</span>
            <span className="text-white/35"> | </span>
            <span className={callDiag.err ? 'text-amber-300' : 'text-white/45'}>
              {callDiag.err || 'ok'}
            </span>
          </div>
        )}
      </div>

      {/* Compact top notification shown when microphone is unavailable/denied/paused */}
      {micPermissionToast && !starsModalOpen && (
        <div
          role="alert"
          aria-live="assertive"
          data-testid="mic-permission-toast"
          className="fixed top-[max(5.5rem,calc(env(safe-area-inset-top)+4.75rem))] sm:top-5 inset-x-4 z-30 mx-auto max-w-md flex items-center justify-between gap-2.5 px-4 py-2.5 rounded-xl bg-[#0e161d]/92 backdrop-blur-xl border border-amber-400/45 text-amber-50 text-xs sm:text-sm font-medium shadow-[0_12px_32px_rgba(0,0,0,0.65)]"
        >
          <span className="leading-snug flex-1">{micPermissionToast}</span>
          <button
            type="button"
            onClick={dismissMicToast}
            aria-label="Dismiss microphone notice"
            data-testid="dismiss-mic-toast-button"
            className="w-8 h-8 rounded-full bg-white/10 hover:bg-white/20 text-white/80 hover:text-white inline-flex items-center justify-center transition-colors cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>
      )}

      {/* Voice Mode: Cinema-grade subtitles + centered microphone button */}
      {!timeExhausted && (
        <MicController
          status={status}
          voiceInitPhase={voiceInitPhase}
          audioLevel={audioLevel}
          subtitleText={subtitleText}
          subtitleProgress={subtitleProgress}
          userSubtitleText={userSubtitleText}
          showSubtitles={subtitlesEnabled}
          needsTapToHear={subtitleNeedsTapToHear}
          canReplaySubtitle={canReplaySubtitle}
          ttsError={subtitleTtsError}
          fallbackRecording={fallbackRecording}
          fallbackSupported={isMediaRecorderFallbackSupported()}
          onReplaySubtitle={() => void handleReplaySubtitle()}
          onFallbackRecordToggle={() => void handleFallbackRecordToggle()}
          onRetryVoice={handleRetryVoice}
          onEnterFallback={handleEnterFallback}
          disabled={!balanceLoaded}
          onToggleMic={handleToggleMic}
          onToggleMute={handleToggleMute}
        />
      )}

      {/* Post-15m Voice Lock Bar: locked Mic trigger + Stars minute packages */}
      <TextFallbackDock
        visible={timeExhausted && !starsModalOpen}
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

      {/* Real Telegram Stars checkout modal for Voice Minutes */}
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

      {/* Device-only conversation history & permanent Stars purchase ledger drawer */}
      <DeviceHistoryDrawer
        open={historyDrawerOpen}
        onClose={() => setHistoryDrawerOpen(false)}
        history={history}
        onClearDeviceHistory={handleClearDeviceHistory}
        dayNumber={balance.dayNumber ?? 1}
        firstSeenTimestamp={firstSeenTimestamp}
        freeSecondsRemaining={balance.freeSecondsRemaining}
        paidSecondsRemaining={balance.paidSecondsRemaining}
        purchaseHistory={purchaseHistory}
        onOpenBuyModal={() => {
          setAutoCheckoutPackageId(null);
          setStarsModalOpen(true);
        }}
        turnLogs={turnLogs}
        micDiagnostics={speechSyncRef.current.getDiagnostics()}
      />

      {/* Fixed Bottom-Right Chat button (safe-area aware, clears bottom call dock & Stars unlock bar) */}
      {!chatDrawerOpen && !starsModalOpen && !historyDrawerOpen && (
        <button
          type="button"
          onClick={() => {
            setChatError(null);
            setChatDrawerOpen(true);
          }}
          aria-label="Chat"
          data-testid="bottom-right-chat-button"
          className={`fixed z-30 right-[max(1rem,env(safe-area-inset-right))] min-h-[46px] px-4 py-2.5 rounded-full bg-[#09121e]/82 hover:bg-cyan-400/22 active:scale-[0.96] backdrop-blur-xl border border-cyan-300/45 text-[#f0fbff] text-sm font-semibold tracking-wide flex items-center gap-2 whitespace-nowrap transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-300 shadow-[0_10px_28px_rgba(0,0,0,0.6),0_0_20px_rgba(56,189,248,0.16)] ${
            timeExhausted
              ? 'bottom-[calc(max(1rem,env(safe-area-inset-bottom))+9.5rem)]'
              : 'bottom-[max(1.75rem,calc(env(safe-area-inset-bottom)+0.75rem))]'
          }`}
        >
          <MessageCircle className="w-4.5 h-4.5 text-cyan-300 shrink-0" aria-hidden="true" />
          <span>Chat</span>
        </button>
      )}

      {/* Premium minimalist text Chat drawer sharing history & strict free TTS */}
      <ChatDrawer
        open={chatDrawerOpen}
        messages={history}
        isSending={chatSending}
        cooldownRemainingSec={chatCooldownSec}
        errorMessage={chatError}
        preferredLang={lockedLanguage ?? nativeLanguage}
        onClose={() => {
          cancelChatMessageTts();
          speechSyncRef.current.endDictation();
          setChatDrawerOpen(false);
        }}
        onSendMessage={handleSendChatMessage}
        onClearHistory={handleClearDeviceHistory}
        onDismissError={() => setChatError(null)}
        onBeforeStartDictation={async () => {
          stopFallbackAudio();
          if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
            try {
              window.speechSynthesis.cancel();
            } catch {
              // ignore
            }
          }
          speechSyncRef.current.beginDictation();
          setCallDiag((prev) => ({
            ...prev,
            err: speechSyncRef.current.getDiagnostics().lastError || '',
          }));
          // Yield a short tick so Android WebView releases the call mic before one-shot dictation starts
          await new Promise((resolve) => window.setTimeout(resolve, 60));
        }}
        onAfterStopDictation={() => {
          speechSyncRef.current.endDictation();
        }}
        onServerTtsFallback={async (text, lang, signal) => {
          const { userId, telegramUserId, tgInitData, sessionToken } = identityRef.current;
          if (!sessionToken && !tgInitData && !telegramUserId) {
            return {
              ok: false,
              error: lang === 'ru-RU' ? 'No RU voice on device' : 'No EN voice on device',
            };
          }
          try {
            const res = await fetch('/api/tts', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                ...(sessionToken ? { 'x-nova-session': sessionToken } : {}),
              },
              signal,
              body: JSON.stringify({
                userId,
                telegram_user_id: telegramUserId,
                tgInitData,
                text,
                language: lang,
                voiceName: NOVA_TENDER_VOICE_NAME,
              }),
            });
            if (!res.ok) {
              return {
                ok: false,
                error: lang === 'ru-RU' ? `No RU voice on device (HTTP ${res.status})` : `TTS HTTP ${res.status}`,
              };
            }
            const data = (await res.json().catch(() => null)) as {
              audioBase64?: string;
              mimeType?: string;
            } | null;
            if (!data?.audioBase64) {
              return {
                ok: false,
                error: lang === 'ru-RU' ? 'No RU voice on device' : 'No EN voice on device',
              };
            }
            const played = await playServerAudioBase64(
              data.audioBase64,
              data.mimeType || 'audio/wav',
              () => !signal.aborted
            );
            return played
              ? { ok: true }
              : {
                  ok: false,
                  error: lang === 'ru-RU' ? 'No RU voice on device' : 'Audio playback blocked',
                };
          } catch (err) {
            if (signal.aborted) return { ok: true };
            const msg = err instanceof Error && err.message ? err.message : 'network';
            return {
              ok: false,
              error: lang === 'ru-RU' ? `No RU voice on device (${msg})` : `TTS error (${msg})`,
            };
          }
        }}
      />

      {/* Global tactile ripple animation on tap */}
      <TapRippleOverlay />
    </main>
  );
}
