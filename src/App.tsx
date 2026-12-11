import { useCallback, useEffect, useRef, useState } from 'react';
import { MessageCircle, UtensilsCrossed, X } from 'lucide-react';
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
import { MAX_USER_MESSAGE_LENGTH, sanitizeUserMessage } from './shared/inputFilter';
import { HISTORY_CONTEXT_LIMIT, restoreFailedTurnSeconds } from './shared/aiFailover';
import { evaluateClientChatCooldown } from './shared/chatRateLimit';
import {
  resolveInitialSpeechHintLang,
  resolveMessagePlaybackLanguage,
  resolveNextConversationLanguage,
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
import {
  STAR_SCAN_PACKAGES,
  type FoodScanBalanceState,
  type StarScanPackageSpec,
} from './shared/foodScanBilling';
import { getFoodUiCopy, resolveFoodUiLanguage } from './shared/foodUiI18n';
import {
  type ActiveFoodScanView,
  FoodScannerSheet,
} from './components/FoodScannerSheet';
import {
  HistoryDrawer,
  HistoryMessage,
  MemoryFact,
} from './components/HistoryDrawer';
import { MicController, NovaVoiceStatus } from './components/MicController';
import { NovaVideoStage } from './components/NovaVideoStage';
import { ScanStarsModal } from './components/ScanStarsModal';
import { TapRippleOverlay } from './components/TapRippleOverlay';
import { TelegramStarsModal } from './components/TelegramStarsModal';
import { TextFallbackDock } from './components/TextFallbackDock';
import { TopTimerBar } from './components/TopTimerBar';
import type { FoodNutritionAnalysis } from './shared/foodVision';
import type { PreparedFoodPhoto } from './utils/imageResize';
import {
  type FoodScanEntry,
  clearFoodDiary,
  persistNativeLanguage,
  removeFoodDiaryEntry,
  saveFoodDiaryEntry,
  syncFoodDiaryFromStorage,
  syncNativeLanguageFromStorage,
} from './utils/foodDiaryStorage';
import {
  getClientIdentity,
  getTelegramWebApp,
  rotateWebIdentity,
  setStoredSessionToken,
} from './utils/clientIdentity';
import {
  type MicPermissionState,
  SpeechSyncController,
  isSpeechRecognitionSupported,
  isSpeechSynthesisSupported,
  queryMicPermissionState,
} from './utils/speechSync';
import {
  hasActiveMicStream,
  releaseMicStreamSingleton,
} from './utils/micStreamSingleton';
import {
  VoiceFallbackRecorderController,
  isMediaRecorderFallbackSupported,
} from './utils/voiceFallbackRecorder';
import type { VoiceInitPhase } from './utils/voicePipeline';
import type { MinuteLedgerItem, PaymentHistoryItem } from './shared/userStateTypes';
import {
  isChatSoundsEnabled,
  playIncomingChatSound,
  playOutgoingChatSound,
  setChatSoundsEnabled as persistChatSoundsEnabled,
  unlockChatSoundAudio,
} from './utils/chatSounds';
import {
  loadLocalUserState,
  mergeChatHistoryLocally,
  saveLocalUserState,
} from './utils/userStateStorage';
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
  const [starScanPackages, setStarScanPackages] = useState<readonly StarScanPackageSpec[]>(() =>
    Object.values(STAR_SCAN_PACKAGES)
  );
  const [scanBalance, setScanBalance] = useState<FoodScanBalanceState | null>(null);
  const scanBalanceRef = useRef<FoodScanBalanceState | null>(null);
  const [scanStarsModalOpen, setScanStarsModalOpen] = useState<boolean>(false);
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
  const [subtitleNeedsTapToHear, setSubtitleNeedsTapToHear] = useState<boolean>(false);
  const [canReplaySubtitle, setCanReplaySubtitle] = useState<boolean>(false);
  const [subtitleTtsError, setSubtitleTtsError] = useState<string | null>(null);

  const [starsModalOpen, setStarsModalOpen] = useState<boolean>(false);
  const [autoCheckoutPackageId, setAutoCheckoutPackageId] = useState<StarPackageId | null>(null);
  const [historyDrawerOpen, setHistoryDrawerOpen] = useState<boolean>(false);
  const [chatInitialSettingsOpen, setChatInitialSettingsOpen] = useState<boolean>(false);
  const [foodScannerOpen, setFoodScannerOpen] = useState<boolean>(false);
  const [foodEntries, setFoodEntries] = useState<FoodScanEntry[]>([]);
  const foodEntriesRef = useRef<FoodScanEntry[]>([]);
  const [activeFoodScan, setActiveFoodScan] = useState<ActiveFoodScanView | null>(null);
  const [scanningFood, setScanningFood] = useState<boolean>(false);
  const [foodScanError, setFoodScanError] = useState<string | null>(null);
  const [nativeLanguage, setNativeLanguage] = useState<string | null>(null);
  const nativeLanguageRef = useRef<string | null>(null);
  const [sendingText, setSendingText] = useState<boolean>(false);
  const [chatSoundsEnabled, setChatSoundsEnabled] = useState<boolean>(() => isChatSoundsEnabled());
  const [chatNotice, setChatNotice] = useState<string | null>(null);
  const lastTextChatSentAtRef = useRef<number>(0);
  const [speakingMessageId, setSpeakingMessageId] = useState<number | null>(null);
  const [listenErrors, setListenErrors] = useState<Record<number, string>>({});
  const speakingMessageIdRef = useRef<number | null>(null);
  const [micPermission, setMicPermission] = useState<MicPermissionState>('unknown');
  const [micPermissionToast, setMicPermissionToast] = useState<string | null>(null);
  const micToastTimerRef = useRef<number | null>(null);

  // Web Speech API controller, single fallback MediaRecorder, & buffered D1 sync refs
  const speechSyncRef = useRef<SpeechSyncController>(new SpeechSyncController('en-US'));
  const fallbackRecorderRef = useRef<VoiceFallbackRecorderController>(
    new VoiceFallbackRecorderController()
  );
  const voiceModeRef = useRef<'speech_recognition' | 'manual_fallback'>('speech_recognition');
  const fallbackAudioRef = useRef<HTMLAudioElement | null>(null);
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
      history: historyRef.current.map(({ imagePreviewUrl: _omit, ...rest }) => rest),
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
        if (Array.isArray(data?.history) && data.history.length > 0) {
          const merged = mergeChatHistoryLocally(
            historyRef.current,
            data.history as HistoryMessage[]
          );
          historyRef.current = merged;
          setHistory(merged);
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
    if (!audio) return;
    try {
      audio.onended = null;
      audio.onerror = null;
      audio.pause();
      audio.src = '';
    } catch {
      // ignore audio stop errors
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

      fallbackRecorderRef.current.cancel();
      speechSyncRef.current.stopRecognition();
      speechSyncRef.current.cancelSynthesis();
      stopFallbackAudio();
      releaseActiveMicStream();
      speakingMessageIdRef.current = null;
      inFlightVoiceTurnRef.current = false;
      inFlightTurnCountRef.current = 0;
      heldTurnSecondsRef.current = 0;

      if (!isUnloading) {
        setFallbackRecording(false);
        setSpeakingMessageId(null);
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

    void syncFoodDiaryFromStorage(identityRef.current.userId).then((entries) => {
      foodEntriesRef.current = entries;
      setFoodEntries(entries);
    });
    void syncNativeLanguageFromStorage(identityRef.current.userId).then((savedNative) => {
      if (savedNative && !nativeLanguageRef.current) {
        nativeLanguageRef.current = savedNative;
        setNativeLanguage(savedNative);
      }
    });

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
      if (Array.isArray(data.starScanPackages) && data.starScanPackages.length > 0) {
        setStarScanPackages(data.starScanPackages as readonly StarScanPackageSpec[]);
      }
      if (data.scanBalance && typeof data.scanBalance === 'object') {
        const srvScanBal = data.scanBalance as FoodScanBalanceState;
        scanBalanceRef.current = srvScanBal;
        setScanBalance(srvScanBal);
      }
      if (typeof data.telegramBotUsername === 'string' && data.telegramBotUsername) {
        setTelegramBotUsername(data.telegramBotUsername);
      }
      const resolvedUid = identityRef.current.userId;
      const localSnap = loadLocalUserState(resolvedUid) ?? cachedLocal;

      const serverHistory = Array.isArray(data.history)
        ? (data.history as HistoryMessage[])
        : [];
      const mergedHistory = mergeChatHistoryLocally(localSnap?.history ?? [], serverHistory);
      historyRef.current = mergedHistory;
      setHistory(mergedHistory);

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
          void persistNativeLanguage(resolvedUid, serverNativeLang);
        }
        const hasPriorHistory = mergedHistory.length > 0;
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
            historyCount: mergedHistory.length,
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
          mergedHistory.length > 0 ? (localSnap.settings.lockedLanguage ?? null) : localSnap.settings.lockedLanguage ?? null;
        lockedLanguageRef.current = localLocked;
        setLockedLanguage(localLocked);
        speechSyncRef.current.setLanguage(
          resolveInitialSpeechHintLang({
            lockedLanguage: localLocked,
            nativeLanguage: nativeLanguageRef.current,
            browserLanguage: typeof navigator !== 'undefined' ? navigator.language : null,
            historyCount: mergedHistory.length,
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

  useEffect(() => {
    if (!balanceLoaded || balance.totalSecondsRemaining > 0) return;
    if (!isActiveRef.current) return;

    stopAllAudioPipeline();
    setAutoCheckoutPackageId(null);
    setStarsModalOpen(true);
  }, [balanceLoaded, balance.totalSecondsRemaining, stopAllAudioPipeline]);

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
      }
    }, 500);

    return () => window.clearInterval(silenceCheckInterval);
  }, [isMicBillingActive, stopAllAudioPipeline]);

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
      if (Array.isArray(data.history) && data.history.length > 0) {
        const merged = mergeChatHistoryLocally(
          historyRef.current,
          data.history as HistoryMessage[]
        );
        historyRef.current = merged;
        setHistory(merged);
      }
      if (Array.isArray(data.memories) && data.memories.length > 0) {
        memoriesRef.current = data.memories as MemoryFact[];
        setMemories(data.memories as MemoryFact[]);
      }
      if (Array.isArray(data.payments) && data.payments.length > 0) {
        paymentsRef.current = data.payments as PaymentHistoryItem[];
        setPayments(data.payments as PaymentHistoryItem[]);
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
      shouldContinue?: () => boolean
    ): Promise<boolean> => {
      if (!audioBase64 || (shouldContinue && !shouldContinue())) {
        return false;
      }
      try {
        stopFallbackAudio();
        speechSyncRef.current.setExternalSpeaking(true);
        const audio = new Audio(
          `data:${mimeType || 'audio/wav'};base64,${audioBase64}`
        );
        fallbackAudioRef.current = audio;
        await new Promise<void>((resolve, reject) => {
          let settled = false;
          const safetyTimer = window.setTimeout(() => {
            if (!settled) {
              settled = true;
              resolve();
            }
          }, 22000);
          const done = (err?: unknown) => {
            if (settled) return;
            settled = true;
            window.clearTimeout(safetyTimer);
            if (err) reject(err);
            else resolve();
          };
          audio.onended = () => done();
          audio.onerror = () => done(new Error('Audio playback failed'));
          void audio.play().catch(done);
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
      shouldContinue?: () => boolean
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
          signal: AbortSignal.timeout(4500),
          body: JSON.stringify({
            userId,
            telegram_user_id: telegramUserId,
            tgInitData,
            text,
            language,
            emotion: emotion || undefined,
          }),
        });
        if (!res.ok) return false;
        const data = (await res.json().catch(() => null)) as {
          audioBase64?: string;
          mimeType?: string;
        } | null;
        if (!data?.audioBase64 || (shouldContinue && !shouldContinue())) {
          return false;
        }
        return await playServerAudioBase64(data.audioBase64, data.mimeType, shouldContinue);
      } catch {
        return false;
      }
    },
    [playServerAudioBase64]
  );

  const runTurnRequest = useCallback(
    async (payload: {
      textInput?: string;
      imageBase64?: string;
      imageMimeType?: string;
      imagePreviewUrl?: string;
      elapsedSeconds?: number;
      fromVoiceSession?: boolean;
      awaitPlayback?: boolean;
    }) => {
      if (secondaryEmotionTimerRef.current !== null) {
        window.clearTimeout(secondaryEmotionTimerRef.current);
        secondaryEmotionTimerRef.current = null;
      }

      speechSyncRef.current.cancelSynthesis();
      stopFallbackAudio();
      speakingMessageIdRef.current = null;
      setSpeakingMessageId(null);

      const { userId, telegramUserId, tgInitData, sessionToken, tzOffsetMinutes } =
        identityRef.current;
      const turnSessionSeq = voiceSessionSeqRef.current;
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
      const fallbackSpeakLang =
        requestLockedLang ||
        resolveInitialSpeechHintLang({
          nativeLanguage: nativeLanguageRef.current,
          browserLanguage: typeof navigator !== 'undefined' ? navigator.language : null,
          historyCount: historyRef.current.length,
        });
      const hintLanguage = requestLockedLang || fallbackSpeakLang;
      const shouldGenerateServerVoice =
        Boolean(payload.fromVoiceSession) && balanceRef.current.totalSecondsRemaining > 0;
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
            signal: AbortSignal.timeout(payload.imageBase64 ? 26000 : 20000),
            body: JSON.stringify({
              userId,
              telegram_user_id: telegramUserId,
              tgInitData,
              tzOffsetMinutes,
              hintLanguage,
              lockedLanguage: requestLockedLang,
              practiceLanguage: requestLockedLang,
              isFirstTurn,
              isVoiceSession: Boolean(payload.fromVoiceSession),
              personalityArchetype: personalityArchetypeRef.current,
              personalityTraits: personalityTraitsRef.current,
              clientHistory: historyRef.current
                .slice(-HISTORY_CONTEXT_LIMIT)
                .map(({ imagePreviewUrl: _omit, ...rest }) => rest),
              lastTopic: lastTopicRef.current,
              deferPersistence: true,
              generateVoice: shouldGenerateServerVoice,
              textInput: payload.textInput,
              ...(payload.imageBase64
                ? {
                    imageBase64: payload.imageBase64,
                    imageMimeType: payload.imageMimeType || 'image/jpeg',
                  }
                : {}),
              elapsedSeconds: payload.fromVoiceSession ? 0 : payload.elapsedSeconds,
            }),
          });
        } catch {
          refundFailedHeldTurnSeconds();
          const baseLang = (fallbackSpeakLang || 'en').toLowerCase().split(/[-_]/)[0];
          const fallbackLine =
            baseLang === 'ru'
              ? 'Извини, связь прервалась на секунду. Повтори, пожалуйста?'
              : baseLang === 'uz'
                ? 'Kechirasiz, aloqa bir soniya uzildi. Yana bir bor aytib bering?'
                : 'Sorry, connection glitched for a second. Could you say that again?';
          setSubtitleText(fallbackLine);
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

        if (!res.ok || data.ok === false || (typeof data.reply === 'string' && !data.reply.trim() && !data.ignored)) {
          refundFailedHeldTurnSeconds();
          if (!payload.fromVoiceSession && typeof data.error === 'string' && data.error.trim()) {
            setChatNotice(data.error.trim());
          }
          const baseLang = (fallbackSpeakLang || 'en').toLowerCase().split(/[-_]/)[0];
          const fallbackLine =
            typeof data.error === 'string' && data.error.trim()
              ? data.error.trim()
              : baseLang === 'ru'
                ? 'Извини, не расслышала из-за сбоя сети. Повтори, пожалуйста!'
                : baseLang === 'uz'
                  ? 'Kechirasiz, tarmoq uzilib qoldi. Yana bir bor aytib bering!'
                  : 'Sorry, I missed that due to a brief connection hiccup. Say that again?';
          setSubtitleText(fallbackLine);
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
      if (typeof data.lastTopic === 'string' && data.lastTopic) {
        lastTopicRef.current = data.lastTopic;
      }
      if (Array.isArray(data.history) && data.history.length > 0) {
        const incoming = data.history as HistoryMessage[];
        const withPreview = payload.imagePreviewUrl
          ? (() => {
              const next = [...incoming];
              for (let idx = next.length - 1; idx >= 0; idx -= 1) {
                if (next[idx]?.role === 'user') {
                  next[idx] = { ...next[idx], imagePreviewUrl: payload.imagePreviewUrl };
                  break;
                }
              }
              return next;
            })()
          : incoming;
        const merged = mergeChatHistoryLocally(historyRef.current, withPreview);
        historyRef.current = merged;
        setHistory(merged);
      }
      if (Array.isArray(data.memories) && data.memories.length > 0) {
        memoriesRef.current = data.memories as MemoryFact[];
        setMemories(data.memories as MemoryFact[]);
      }
      if (Array.isArray(data.payments) && data.payments.length > 0) {
        paymentsRef.current = data.payments as PaymentHistoryItem[];
        setPayments(data.payments as PaymentHistoryItem[]);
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
            void persistNativeLanguage(identityRef.current.userId, initialNative);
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

      const replyLang =
        data.lockedLanguage || lockedLanguageRef.current || data.detectedLanguage || 'en-US';
      if (data.reply) {
        lastAiReplyRef.current = {
          text: data.reply,
          lang: replyLang,
          rate: turnProsody.speakingRate,
          pitch: turnProsody.pitchShift,
          emotionId: resolvedPrimaryId,
        };
        setSubtitleNeedsTapToHear(false);
        setSubtitleTtsError(null);
        setCanReplaySubtitle(true);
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
            isActiveRef.current && voiceSessionSeqRef.current === turnSessionSeq;

          // 1) Prefer crisp server-generated voice included directly in /api/chat (eliminates WebView 0-voice silence)
          if (typeof data.audioBase64 === 'string' && data.audioBase64.length > 0) {
            const playedDirect = await playServerAudioBase64(
              data.audioBase64,
              typeof data.audioMimeType === 'string' ? data.audioMimeType : 'audio/wav',
              canKeepPlaying
            );
            if (playedDirect && voiceSessionSeqRef.current === turnSessionSeq) {
              setSubtitleNeedsTapToHear(false);
              setSubtitleTtsError(null);
              return;
            }
          }

          // 2) Device Web Speech synthesis
          const speakResult = isSpeechSynthesisSupported()
            ? await speechSyncRef.current.speakWithSynthesis(data.reply, replyLang, {
                rate: turnProsody.speakingRate,
                pitch: turnProsody.pitchShift,
                maxDurationMs: 25000,
                startTimeoutMs: 1200,
                onStart: () => {
                  if (voiceSessionSeqRef.current === turnSessionSeq) {
                    setSubtitleTtsError(null);
                  }
                },
                onStartTimeout: (errMsg) => {
                  if (voiceSessionSeqRef.current === turnSessionSeq) {
                    setSubtitleTtsError(errMsg);
                  }
                },
                onError: (errMsg) => {
                  if (voiceSessionSeqRef.current === turnSessionSeq) {
                    setSubtitleTtsError(errMsg);
                  }
                },
                onProgress: (progress) => onPlaybackProgress(progress),
              })
            : {
                completed: false,
                didStart: false,
                reason: 'unsupported' as const,
                errorMessage: 'No device voice installed',
              };

          // 3) Dedicated /api/tts rescue only if /api/chat had no inline audio AND device synth failed
          if (
            !speakResult.completed &&
            speakResult.reason !== 'cancelled' &&
            !data.audioBase64 &&
            canKeepPlaying()
          ) {
            const playedFallback = await tryPlayServerTtsFallback(
              data.reply,
              replyLang,
              resolvedPrimaryId,
              canKeepPlaying
            );
            if (playedFallback && voiceSessionSeqRef.current === turnSessionSeq) {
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
        if (!payload.fromVoiceSession && data.reply && !data.ignored) {
          playIncomingChatSound();
        }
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
    [
      applyEmotionState,
      dispatchVoiceEvent,
      playServerAudioBase64,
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
          'Hands-free speech unavailable here — use Tap to Speak below or open Chat.'
        );
        void startServerBillingSession(mySeq);
        return;
      }
      stopAllAudioPipeline({ skipServerStop: true });
      syncStatus('idle');
      showMicPermissionToast(
        'Voice recognition is not supported in this browser — type in Chat below.'
      );
      return;
    }

    voiceModeRef.current = 'speech_recognition';
    setVoiceInitPhase('streaming');
    syncStatus('listening');
    applyEmotionState('warmwelcome');

    const initialSpeechLang = resolveInitialSpeechHintLang({
      lockedLanguage: lockedLanguageRef.current,
      nativeLanguage: nativeLanguageRef.current,
      browserLanguage: typeof navigator !== 'undefined' ? navigator.language : null,
      historyCount: historyRef.current.length,
    });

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
          setSubtitleText(interim);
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
        const { valid, cleanText } = sanitizeUserMessage(rawTranscript);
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

        // Enforce language lock strictly ONLY after Turn 1 has locked onto user's language
        if (lockedLanguageRef.current && historyRef.current.length > 0) {
          const langCheck = resolveNextConversationLanguage({
            currentLanguage: lockedLanguageRef.current,
            userText: cleanText,
          });
          if (langCheck.shouldIgnoreForeignSpeech) {
            return;
          }
        }

        speechSyncRef.current.pauseRecognition('THINKING');
        inFlightVoiceTurnRef.current = true;
        setAudioLevel(0);
        syncStatus('thinking');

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
            // Keep voice session listening seamlessly even after transient errors
          } finally {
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
                  lockedLanguageRef.current || initialSpeechLang
                );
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
            'Voice recognition is not supported in this browser — type in Chat below.'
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
            ? 'Microphone busy in Telegram — tap Retry, Push-to-Talk, or Chat.'
            : code === 'not-allowed'
              ? 'Microphone access needed — tap Retry after allowing mic or use Chat.'
              : code === 'network'
                ? 'Voice network interrupted — tap Retry or use Chat.'
                : 'Microphone paused — tap Retry, Push-to-Talk, or Chat.'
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
            ? 'Microphone permission denied — allow mic access or use Chat.'
            : 'Microphone busy — try again in a second or use Chat.'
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
    } else if (
      speakingMessageIdRef.current !== null ||
      statusRef.current === 'speaking'
    ) {
      speechSyncRef.current.cancelSynthesis();
      speakingMessageIdRef.current = null;
      setSpeakingMessageId(null);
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

    const replayLang =
      lastAiReplyRef.current?.lang || lockedLanguageRef.current || 'en-US';
    const replayEmotionId =
      lastAiReplyRef.current?.emotionId || currentEmotionRef.current;
    const replayProsody = resolveVoiceProsody({
      emotionId: replayEmotionId,
      archetypeId: personalityArchetypeRef.current,
      traits: personalityTraitsRef.current,
    });
    const rate = lastAiReplyRef.current?.rate ?? replayProsody.speakingRate;
    const pitch = lastAiReplyRef.current?.pitch ?? replayProsody.pitchShift;

    const mySeq = voiceSessionSeqRef.current;
    const wasInCall = isActiveRef.current;
    const wasMutedOrPaused =
      statusRef.current === 'muted' || statusRef.current === 'paused';

    setSubtitleNeedsTapToHear(false);
    setSubtitleTtsError(null);
    speechSyncRef.current.unlockAudioOnTap();
    stopFallbackAudio();

    if (wasInCall && !wasMutedOrPaused) {
      speechSyncRef.current.pauseRecognition();
      dispatchVoiceEvent({ type: 'AI_REPLY_RECEIVED', shouldSpeak: true });
    } else if (!wasInCall) {
      syncStatus('speaking');
    }

    const res = isSpeechSynthesisSupported()
      ? await speechSyncRef.current.speakWithSynthesis(replyText, replayLang, {
          rate,
          pitch,
          maxDurationMs: 25000,
          startTimeoutMs: 1500,
        })
      : {
          completed: false,
          didStart: false,
          reason: 'unsupported' as const,
          errorMessage: 'No device voice installed',
        };

    if (!res.completed && res.reason !== 'cancelled') {
      const playedFallback = await tryPlayServerTtsFallback(
        replyText,
        replayLang,
        replayEmotionId,
        () => voiceSessionSeqRef.current === mySeq
      );
      if (!playedFallback) {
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
          lockedLanguageRef.current ||
            resolveInitialSpeechHintLang({
              nativeLanguage: nativeLanguageRef.current,
              browserLanguage: typeof navigator !== 'undefined' ? navigator.language : null,
              historyCount: historyRef.current.length,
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

  const handleChangePracticeLanguage = async (nextLang: string | null) => {
    const previous = lockedLanguageRef.current;
    practiceLanguageVersionRef.current += 1;
    const changeVersion = practiceLanguageVersionRef.current;
    const normalizedLang = nextLang || 'en-US';
    lockedLanguageRef.current = normalizedLang;
    setLockedLanguage(normalizedLang);
    speechSyncRef.current.setLanguage(normalizedLang);
    if (
      isActiveRef.current &&
      statusRef.current !== 'muted' &&
      statusRef.current !== 'paused' &&
      statusRef.current !== 'speaking'
    ) {
      speechSyncRef.current.pauseRecognition();
      speechSyncRef.current.resumeRecognition(normalizedLang);
    }
    persistLocalSnapshot();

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
          lockedLanguage: normalizedLang,
          practice_language: normalizedLang,
        }),
      });
      if (!res.ok) throw new Error('Failed to save practice language');
    } catch {
      if (practiceLanguageVersionRef.current === changeVersion) {
        lockedLanguageRef.current = previous;
        setLockedLanguage(previous);
        speechSyncRef.current.setLanguage(previous || 'en-US');
      }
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
      hasUnsyncedStateRef.current = false;
      lastTopicRef.current = null;
      speechSyncRef.current.cancelSynthesis();
      speakingMessageIdRef.current = null;
      setSpeakingMessageId(null);
      historyRef.current = [];
      setHistory([]);
      memoriesRef.current = [];
      setMemories([]);
      if (Array.isArray(data.payments) && data.payments.length > 0) {
        paymentsRef.current = data.payments;
        setPayments(data.payments);
      }
      if (Array.isArray(data.minuteLedger) && data.minuteLedger.length > 0) {
        minuteLedgerRef.current = data.minuteLedger;
        setMinuteLedger(data.minuteLedger);
      }
      lastAiReplyRef.current = null;
      setSubtitleNeedsTapToHear(false);
      setCanReplaySubtitle(false);
      setSubtitleText('');
      lockedLanguageRef.current = null;
      setLockedLanguage(null);
      setUserMood('neutral');
      setAdaptedStyle(getPersonalityArchetypeSpec(personalityArchetypeRef.current).label);
      speechSyncRef.current.setLanguage(
        resolveInitialSpeechHintLang({
          nativeLanguage: nativeLanguageRef.current,
          browserLanguage: typeof navigator !== 'undefined' ? navigator.language : null,
          historyCount: 0,
        })
      );
      persistLocalSnapshot();
    } catch {
      // ignore delete failure silently
    }
  };

  const handleToggleChatSounds = useCallback((enabled: boolean) => {
    setChatSoundsEnabled(enabled);
    persistChatSoundsEnabled(enabled);
    if (enabled) {
      unlockChatSoundAudio();
    }
  }, []);

  const handleClearChatNotice = useCallback(() => {
    setChatNotice(null);
  }, []);

  const handleSendTextMessage = async (
    text: string,
    image?: { base64: string; mimeType: string; previewUrl?: string },
    onAccepted?: () => void
  ) => {
    let acceptedText = '';
    if (text.trim()) {
      const sanitized = sanitizeUserMessage(text);
      if (sanitized.tooLong) {
        setChatNotice(`Message is too long (max ${MAX_USER_MESSAGE_LENGTH} characters).`);
        return;
      }
      if (!sanitized.valid && !image?.base64) return;
      acceptedText = sanitized.valid ? sanitized.cleanText : '';
    } else if (!image?.base64) {
      return;
    }

    if (!image?.base64) {
      const cooldown = evaluateClientChatCooldown(lastTextChatSentAtRef.current);
      if (!cooldown.allowed) {
        setChatNotice('Please wait a moment before sending another message.');
        return;
      }
    }

    setChatNotice(null);
    lastTextChatSentAtRef.current = Date.now();
    unlockChatSoundAudio();
    playOutgoingChatSound();
    onAccepted?.();
    setSendingText(true);
    try {
      await runTurnRequest({
        textInput: acceptedText || undefined,
        imageBase64: image?.base64,
        imageMimeType: image?.mimeType,
        imagePreviewUrl: image?.previewUrl,
        elapsedSeconds: 0,
        awaitPlayback: false,
      });
    } catch {
      // silent standby recovery without UI error banners
    } finally {
      setSendingText(false);
    }
  };

  const fetchFoodScanStatus = useCallback(async (startTrial = false) => {
    try {
      if (
        !identityRef.current.sessionToken &&
        !identityRef.current.tgInitData &&
        sessionReadyPromiseRef.current
      ) {
        await sessionReadyPromiseRef.current.catch(() => {});
      }
      const id = identityRef.current;
      const params = new URLSearchParams({
        userId: id.userId,
        telegram_user_id: id.telegramUserId || '',
        tgInitData: id.tgInitData || '',
        ...(startTrial ? { startTrial: '1' } : {}),
      });
      const res = await fetch(`/api/food-scans/status?${params.toString()}`, {
        headers: id.sessionToken ? { 'x-nova-session': id.sessionToken } : undefined,
      });
      if (!res.ok) return;
      const data = (await res.json().catch(() => ({}))) as {
        scanBalance?: FoodScanBalanceState;
        starScanPackages?: StarScanPackageSpec[];
      };
      if (data.scanBalance && typeof data.scanBalance === 'object') {
        scanBalanceRef.current = data.scanBalance;
        setScanBalance(data.scanBalance);
      }
      if (Array.isArray(data.starScanPackages) && data.starScanPackages.length > 0) {
        setStarScanPackages(data.starScanPackages);
      }
    } catch {
      // ignore transient network check
    }
  }, []);

  const handleOpenFoodScanner = useCallback(() => {
    setFoodScanError(null);
    setFoodScannerOpen(true);
    void fetchFoodScanStatus(true);
  }, [fetchFoodScanStatus]);

  const handleScanFoodPhoto = useCallback(
    async (
      photo: PreparedFoodPhoto,
      caption: string,
      _options?: { forceFresh?: boolean }
    ) => {
      setFoodScanError(null);
      setScanningFood(true);
      try {
        if (
          !identityRef.current.sessionToken &&
          !identityRef.current.tgInitData &&
          sessionReadyPromiseRef.current
        ) {
          await sessionReadyPromiseRef.current.catch(() => {});
        }

        const id = identityRef.current;
        const targetNative = nativeLanguageRef.current || lockedLanguageRef.current || undefined;
        const res = await fetch('/api/analyze-food', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(id.sessionToken ? { 'x-nova-session': id.sessionToken } : {}),
          },
          body: JSON.stringify({
            userId: id.userId,
            telegram_user_id: id.telegramUserId,
            tgInitData: id.tgInitData,
            sessionToken: id.sessionToken,
            tzOffsetMinutes: id.tzOffsetMinutes,
            imageBase64: photo.base64,
            imageMimeType: photo.mimeType,
            caption: caption || undefined,
            nativeLanguage: targetNative,
            lockedLanguage: lockedLanguageRef.current || undefined,
          }),
        });

        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          code?: string;
          error?: string;
          provider?: string;
          emotionId?: string;
          scanBalance?: FoodScanBalanceState;
          analysis?: FoodNutritionAnalysis;
        };

        if (data.scanBalance && typeof data.scanBalance === 'object') {
          scanBalanceRef.current = data.scanBalance;
          setScanBalance(data.scanBalance);
        }

        if (res.status === 402 || data.code === 'NO_SCANS_LEFT') {
          setScanStarsModalOpen(true);
          return;
        }

        if (!res.ok || data.ok === false || !data.analysis) {
          const uiCopy = getFoodUiCopy(
            resolveFoodUiLanguage(nativeLanguageRef.current || lockedLanguageRef.current)
          );
          setFoodScanError(data.error?.trim() || uiCopy.errorTitle);
          return;
        }

        if (!nativeLanguageRef.current && data.analysis.language) {
          nativeLanguageRef.current = data.analysis.language;
          setNativeLanguage(data.analysis.language);
          void persistNativeLanguage(id.userId, data.analysis.language);
        }

        const savedEntry: FoodScanEntry = {
          id: `food_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          dishName: data.analysis.dishName,
          ingredients: data.analysis.ingredients,
          totalGrams: data.analysis.totalGrams,
          calories: data.analysis.calories,
          protein: data.analysis.protein,
          fat: data.analysis.fat,
          carbs: data.analysis.carbs,
          tip: data.analysis.tip,
          summaryText: data.analysis.summaryText,
          language: data.analysis.language,
          imageHash: photo.imageHash,
          previewUrl: photo.previewUrl,
          provider: data.provider,
          createdAt: Date.now(),
        };
        const nextEntries = await saveFoodDiaryEntry(id.userId, savedEntry);
        foodEntriesRef.current = nextEntries;
        setFoodEntries(nextEntries);
        setActiveFoodScan({
          entry: savedEntry,
          previewUrl: photo.previewUrl,
          fromCache: false,
          provider: data.provider,
        });

        if (data.emotionId) {
          applyEmotionState(data.emotionId);
        }

        // Mirror food analysis into local chat history without touching practice_language
        const now = Date.now();
        const userLabel = caption
          ? `[Food photo] ${caption}`
          : `[Food photo] ${data.analysis.dishName}`;
        const foodMessages: HistoryMessage[] = [
          {
            id: now,
            role: 'user',
            content: userLabel,
            language: data.analysis.language,
            emotion: 'genuinecuriosity',
            createdAt: now,
            imagePreviewUrl: photo.previewUrl,
          },
          {
            id: now + 1,
            role: 'assistant',
            content: data.analysis.summaryText,
            language: data.analysis.language,
            emotion: data.emotionId || 'warmwelcome',
            createdAt: now + 1,
          },
        ];
        const merged = mergeChatHistoryLocally(historyRef.current, foodMessages);
        historyRef.current = merged;
        setHistory(merged);
        playIncomingChatSound();
      } catch {
        const uiCopy = getFoodUiCopy(
          resolveFoodUiLanguage(nativeLanguageRef.current || lockedLanguageRef.current)
        );
        setFoodScanError(uiCopy.errorTitle);
      } finally {
        setScanningFood(false);
      }
    },
    [applyEmotionState]
  );

  const handleScansCredited = useCallback(
    (
      nextScanBalance: FoodScanBalanceState,
      nextHistory?: HistoryMessage[],
      nextPayments?: PaymentHistoryItem[]
    ) => {
      scanBalanceRef.current = nextScanBalance;
      setScanBalance(nextScanBalance);
      setFoodScanError(null);
      if (Array.isArray(nextHistory) && nextHistory.length > 0) {
        const merged = mergeChatHistoryLocally(historyRef.current, nextHistory);
        historyRef.current = merged;
        setHistory(merged);
      }
      if (Array.isArray(nextPayments) && nextPayments.length > 0) {
        paymentsRef.current = nextPayments;
        setPayments(nextPayments);
      }
      persistLocalSnapshot();
      void refreshHistoryFromServer();
    },
    [persistLocalSnapshot, refreshHistoryFromServer]
  );

  const handleDeleteFoodEntry = useCallback((entryId: string) => {
    void removeFoodDiaryEntry(identityRef.current.userId, entryId).then((nextEntries) => {
      foodEntriesRef.current = nextEntries;
      setFoodEntries(nextEntries);
      setActiveFoodScan((prev) => (prev?.entry.id === entryId ? null : prev));
    });
  }, []);

  const handleClearFoodLog = useCallback(() => {
    void clearFoodDiary(identityRef.current.userId).then(() => {
      foodEntriesRef.current = [];
      setFoodEntries([]);
      setActiveFoodScan(null);
    });
  }, []);

  const handleListenMessage = useCallback(
    async (msg: HistoryMessage) => {
      if (speakingMessageIdRef.current === msg.id) {
        speechSyncRef.current.cancelSynthesis();
        stopFallbackAudio();
        speakingMessageIdRef.current = null;
        setSpeakingMessageId(null);
        if (
          isActiveRef.current &&
          statusRef.current !== 'muted' &&
          statusRef.current !== 'paused' &&
          statusRef.current !== 'microphone_busy'
        ) {
          if (voiceModeRef.current === 'manual_fallback') {
            syncStatus('manual_fallback');
          } else {
            syncStatus('listening');
            speechSyncRef.current.resumeRecognition(
              lockedLanguageRef.current ||
                resolveInitialSpeechHintLang({
                  nativeLanguage: nativeLanguageRef.current,
                  browserLanguage: typeof navigator !== 'undefined' ? navigator.language : null,
                  historyCount: historyRef.current.length,
                })
            );
          }
        } else if (!isActiveRef.current) {
          syncStatus('idle');
          applyEmotionState(getPersonalityArchetypeSpec(personalityArchetypeRef.current).idleEmotion);
        }
        return;
      }

      setListenErrors((prev) => {
        if (!prev[msg.id]) return prev;
        const next = { ...prev };
        delete next[msg.id];
        return next;
      });

      if (secondaryEmotionTimerRef.current !== null) {
        window.clearTimeout(secondaryEmotionTimerRef.current);
        secondaryEmotionTimerRef.current = null;
      }

      speechSyncRef.current.unlockAudioOnTap();
      stopFallbackAudio();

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

      const listenProsody = resolveVoiceProsody({
        emotionId: messageEmotion,
        archetypeId: personalityArchetypeRef.current,
        traits: personalityTraits,
      });
      setActiveProsody(listenProsody);

      const listenTimeline = buildEmotionTimeline({
        replyText: msg.content,
        primaryEmotionId: messageEmotion,
        archetypeId: personalityArchetypeRef.current,
      });
      setPreloadEmotions(listenTimeline.map((c) => c.emotionId));

      speakingMessageIdRef.current = msg.id;
      setSpeakingMessageId(msg.id);
      syncStatus('speaking');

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

      if (isActiveRef.current) {
        speechSyncRef.current.pauseRecognition();
      }

      try {
        const result = isSpeechSynthesisSupported()
          ? await speechSyncRef.current.speakWithSynthesis(msg.content, targetLang, {
              rate: listenProsody.speakingRate,
              pitch: listenProsody.pitchShift,
              maxDurationMs: 25000,
              startTimeoutMs: 1500,
              onProgress: (progress) => applyListenCueProgress(progress),
            })
          : {
              completed: false,
              didStart: false,
              reason: 'unsupported' as const,
              errorMessage: 'No device voice installed',
            };

        if (
          speakingMessageIdRef.current === msg.id &&
          !result.completed &&
          result.reason !== 'cancelled'
        ) {
          const playedFallback = await tryPlayServerTtsFallback(
            msg.content,
            targetLang,
            messageEmotion,
            () => speakingMessageIdRef.current === msg.id
          );
          if (!playedFallback && speakingMessageIdRef.current === msg.id) {
            setListenErrors((prev) => ({
              ...prev,
              [msg.id]: result.errorMessage || 'TTS unavailable',
            }));
          }
        }
      } finally {
        if (speakingMessageIdRef.current === msg.id) {
          speakingMessageIdRef.current = null;
          setSpeakingMessageId(null);
          if (
            isActiveRef.current &&
            statusRef.current !== 'muted' &&
            statusRef.current !== 'paused' &&
            statusRef.current !== 'microphone_busy'
          ) {
            if (voiceModeRef.current === 'manual_fallback') {
              syncStatus('manual_fallback');
            } else {
              syncStatus('listening');
              speechSyncRef.current.resumeRecognition(
                lockedLanguageRef.current ||
                  resolveInitialSpeechHintLang({
                    nativeLanguage: nativeLanguageRef.current,
                    browserLanguage: typeof navigator !== 'undefined' ? navigator.language : null,
                    historyCount: historyRef.current.length,
                  })
              );
            }
          } else if (!isActiveRef.current) {
            syncStatus('idle');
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
    [
      applyEmotionState,
      lockedLanguage,
      personalityTraits,
      stopFallbackAudio,
      syncStatus,
      tryPlayServerTtsFallback,
    ]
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
      if (Array.isArray(nextHistory) && nextHistory.length > 0) {
        const merged = mergeChatHistoryLocally(historyRef.current, nextHistory);
        historyRef.current = merged;
        setHistory(merged);
      }
      if (Array.isArray(nextPayments) && nextPayments.length > 0) {
        paymentsRef.current = nextPayments;
        setPayments(nextPayments);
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

      {/* Compact top notification shown when microphone is unavailable/denied/paused with 1-tap Open Chat fallback */}
      {micPermissionToast && !historyDrawerOpen && !starsModalOpen && (
        <div
          role="alert"
          aria-live="assertive"
          data-testid="mic-permission-toast"
          className="fixed top-[max(5.5rem,calc(env(safe-area-inset-top)+4.75rem))] sm:top-5 inset-x-4 z-30 mx-auto max-w-md flex items-center justify-between gap-2.5 px-4 py-2.5 rounded-xl bg-[#0e161d]/92 backdrop-blur-xl border border-amber-400/45 text-amber-50 text-xs sm:text-sm font-medium shadow-[0_12px_32px_rgba(0,0,0,0.65)]"
        >
          <span className="leading-snug flex-1">{micPermissionToast}</span>
          <div className="shrink-0 flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                dismissMicToast();
                setChatInitialSettingsOpen(false);
                setHistoryDrawerOpen(true);
                void refreshHistoryFromServer();
              }}
              data-testid="toast-open-chat-button"
              className="px-2.5 py-1 rounded-lg bg-[#24ff82]/20 hover:bg-[#24ff82]/30 border border-[#24ff82]/45 text-[#24ff82] text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap"
            >
              Open Chat
            </button>
            <button
              type="button"
              onClick={dismissMicToast}
              aria-label="Dismiss microphone notice"
              data-testid="dismiss-mic-toast-button"
              className="w-7 h-7 rounded-lg bg-white/10 hover:bg-white/20 text-white/80 hover:text-white inline-flex items-center justify-center transition-colors cursor-pointer"
            >
              <X className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>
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
          needsTapToHear={subtitleNeedsTapToHear}
          canReplaySubtitle={canReplaySubtitle}
          ttsError={subtitleTtsError}
          fallbackRecording={fallbackRecording}
          fallbackSupported={isMediaRecorderFallbackSupported()}
          onReplaySubtitle={() => void handleReplaySubtitle()}
          onFallbackRecordToggle={() => void handleFallbackRecordToggle()}
          onRetryVoice={handleRetryVoice}
          onEnterFallback={handleEnterFallback}
          onOpenChat={() => {
            dismissMicToast();
            setChatInitialSettingsOpen(false);
            setHistoryDrawerOpen(true);
            void refreshHistoryFromServer();
          }}
          disabled={!balanceLoaded}
          onToggleMic={handleToggleMic}
          onToggleMute={handleToggleMute}
        />
      )}

      {/* Bottom-Left Corner: High-visibility localized Food Calorie Scanner button */}
      {!historyDrawerOpen && !starsModalOpen && !scanStarsModalOpen && !foodScannerOpen && (() => {
        const foodCopy = getFoodUiCopy(
          resolveFoodUiLanguage(nativeLanguage || lockedLanguage)
        );
        return (
          <button
            type="button"
            onClick={handleOpenFoodScanner}
            aria-label={foodCopy.mainButton}
            data-testid="food-scanner-button"
            className={`fixed left-4 sm:left-6 z-20 ${
              timeExhausted
                ? 'bottom-[max(9rem,calc(env(safe-area-inset-bottom)+8rem))]'
                : 'bottom-[max(1.75rem,env(safe-area-inset-bottom))]'
            } min-h-[46px] px-3.5 sm:px-4 py-2.5 rounded-full bg-gradient-to-r from-[#ff7a45] via-[#ff9f2e] to-[#f5b700] hover:brightness-105 active:scale-[0.97] text-[#160b03] border border-amber-200/70 text-xs sm:text-sm font-bold flex items-center gap-2 shadow-[0_8px_26px_rgba(255,145,45,0.42)] transition-all cursor-pointer whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300`}
          >
            <UtensilsCrossed className="w-4 h-4 shrink-0 stroke-[2.3]" aria-hidden="true" />
            <span>{foodCopy.mainButton}</span>
          </button>
        );
      })()}

      {/* Bottom-Right Corner: Neat English Chat Button opening Telegram-style Chat (NO AI avatar on button) */}
      {!historyDrawerOpen && !starsModalOpen && !scanStarsModalOpen && !foodScannerOpen && (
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

      {/* TEXT_ONLY Post-15m Voice Lock Bar: locked Mic trigger + Stars packages */}
      <TextFallbackDock
        visible={timeExhausted && !starsModalOpen && !scanStarsModalOpen && !historyDrawerOpen && !foodScannerOpen}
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

      {/* Real Telegram Stars checkout modal for Permanent Food Scans */}
      <ScanStarsModal
        open={scanStarsModalOpen}
        userId={identityRef.current.userId}
        tgInitData={identityRef.current.tgInitData}
        sessionToken={identityRef.current.sessionToken}
        packages={starScanPackages}
        telegramBotUsername={telegramBotUsername}
        scanBalance={scanBalance}
        uiLanguage={resolveFoodUiLanguage(nativeLanguage || lockedLanguage)}
        onClose={() => setScanStarsModalOpen(false)}
        onScansCredited={handleScansCredited}
      />

      {/* Real Camera + Gallery AI Food Calorie Scanner & Device-Only IndexedDB History Sheet */}
      <FoodScannerSheet
        open={foodScannerOpen}
        uiLanguage={resolveFoodUiLanguage(nativeLanguage || lockedLanguage)}
        scanBalance={scanBalance}
        foodEntries={foodEntries}
        activeScan={activeFoodScan}
        scanning={scanningFood}
        scanError={foodScanError}
        onClose={() => setFoodScannerOpen(false)}
        onOpenBuyScans={() => setScanStarsModalOpen(true)}
        onScanPhoto={handleScanFoodPhoto}
        onDeleteEntry={handleDeleteFoodEntry}
        onClearHistory={handleClearFoodLog}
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
        chatSoundsEnabled={chatSoundsEnabled}
        chatNotice={chatNotice}
        lockedLanguage={lockedLanguage}
        personalityArchetype={personalityArchetype}
        personalityTraits={personalityTraits}
        micLocked={timeExhausted}
        sendingText={sendingText}
        speakingMessageId={speakingMessageId}
        listenErrors={listenErrors}
        onClose={() => setHistoryDrawerOpen(false)}
        onToggleMemory={(val) => void handleToggleMemory(val)}
        onToggleSubtitles={(val) => void handleToggleSubtitles(val)}
        onToggleChatSounds={handleToggleChatSounds}
        onClearChatNotice={handleClearChatNotice}
        onChangePracticeLanguage={(lang) => void handleChangePracticeLanguage(lang)}
        onSelectArchetype={(id) => void handleSelectArchetype(id)}
        onResetPersonality={() => void handleResetPersonality()}
        onDeleteHistory={handleDeleteHistory}
        onSendTextMessage={handleSendTextMessage}
        onListenMessage={(msg) => void handleListenMessage(msg)}
        onOpenFoodScanner={() => {
          setHistoryDrawerOpen(false);
          handleOpenFoodScanner();
        }}
      />

      {/* Global tactile ripple animation on tap */}
      <TapRippleOverlay />
    </main>
  );
}
