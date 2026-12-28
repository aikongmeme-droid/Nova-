import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MessageCircle, Sparkles, X } from 'lucide-react';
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
} from './shared/aiFailover';
import {
  type CallLanguageMode,
  detectShortLangFromText,
  resolveCallSttLang,
  resolveInitialSpeechHintLang,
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
import { BillingHistoryDrawer } from './components/BillingHistoryDrawer';
import { ChatDrawer } from './components/ChatDrawer';
import { MicController, NovaVoiceStatus } from './components/MicController';
import { NovaVideoStage } from './components/NovaVideoStage';
import { TapRippleOverlay } from './components/TapRippleOverlay';
import { TelegramStarsModal } from './components/TelegramStarsModal';
import { TopTimerBar } from './components/TopTimerBar';
import {
  getClientIdentity,
  getTelegramWebApp,
  rotateWebIdentity,
  setStoredSessionToken,
} from './utils/clientIdentity';
import { formatNovaNotice, getNovaDailyAccent } from './utils/novaGreeting';
import { DEFAULT_MULTILINGUAL_TTS_VOICE } from './shared/edgeTtsVoices';
import {
  FAST_END_OF_SPEECH_MS,
  type MicPermissionState,
  SpeechSyncController,
  getSharedAudioContext,
  getSharedFallbackAudioElement,
  isSpeechRecognitionSupported,
  queryMicPermissionState,
  resolveStrictTtsLanguageFromText,
} from './utils/speechSync';
import {
  createTtsQueuePlayer,
  fetchEdgeTtsMp3,
} from './utils/ttsQueuePlayer';
import {
  DEFAULT_FETCH_TIMEOUT_MS,
  resolveDefaultNovattsWorkerUrl,
  speakWithInstantFallback,
  type TtsProviderUsed,
} from './utils/novaTtsCascade';
import {
  getOptionalTtsWorkerUrl,
  stopNoRobotSpeech,
  warmupLiveVoices,
} from './utils/speakNoRobot';
import {
  hasActiveMicStream,
  releaseMicStreamSingleton,
} from './utils/micStreamSingleton';
import {
  VoiceFallbackRecorderController,
  isMediaRecorderFallbackSupported,
} from './utils/voiceFallbackRecorder';
import type { VoiceInitPhase } from './utils/voicePipeline';
import { canActivateMicrophone, deductUsageSeconds } from './shared/billing';
import type {
  HistoryMessage,
  MemoryFact,
  MinuteLedgerItem,
  PaymentHistoryItem,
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

const ACTIVE_CALL_SYNC_INTERVAL_MS = 15_000;
const BUFFER_SYNC_INTERVAL_MS = 240_000;

export default function App() {
  const identityRef = useRef(getClientIdentity());

  const [sessionReady, setSessionReady] = useState<boolean>(false);
  const [history, setHistory] = useState<HistoryMessage[]>([]);
  const historyRef = useRef<HistoryMessage[]>([]);
  const [memories, setMemories] = useState<MemoryFact[]>([]);
  const memoriesRef = useRef<MemoryFact[]>([]);
  const kvBoundRef = useRef<boolean>(false);
  const liveWsSupportedRef = useRef<boolean>(false);
  const stateHydratedRef = useRef<boolean>(false);
  const activeServerSessionStartedRef = useRef<boolean>(false);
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

  const [chatDrawerOpen, setChatDrawerOpen] = useState<boolean>(false);
  const [starsModalOpen, setStarsModalOpen] = useState<boolean>(false);
  const [billingDrawerOpen, setBillingDrawerOpen] = useState<boolean>(false);
  const [billingRefreshing, setBillingRefreshing] = useState<boolean>(false);
  // Server-only billing state — NEVER persisted to localStorage or IndexedDB
  const [freeSecondsRemaining, setFreeSecondsRemaining] = useState<number>(0);
  const freeSecondsRef = useRef<number>(0);
  const [paidSecondsRemaining, setPaidSecondsRemaining] = useState<number>(0);
  const paidSecondsRef = useRef<number>(0);
  const [secondsUntilDailyReset, setSecondsUntilDailyReset] = useState<number | null>(null);
  const [payments, setPayments] = useState<PaymentHistoryItem[]>([]);
  const [minuteLedger, setMinuteLedger] = useState<MinuteLedgerItem[]>([]);
  const pendingCallSecondsRef = useRef<number>(0);
  const tickInFlightRef = useRef<boolean>(false);
  const [chatSending, setChatSending] = useState<boolean>(false);
  const [chatCooldownSec, setChatCooldownSec] = useState<number>(0);
  const [chatError, setChatError] = useState<string | null>(null);
  const chatCooldownTimerRef = useRef<number | null>(null);
  const [nativeLanguage, setNativeLanguage] = useState<string | null>(null);
  const nativeLanguageRef = useRef<string | null>(null);
  const [micPermission, setMicPermission] = useState<MicPermissionState>('unknown');
  const [micPermissionToast, setMicPermissionToast] = useState<string | null>(null);
  const micToastTimerRef = useRef<number | null>(null);
  const [callLangMode, setCallLangMode] = useState<CallLanguageMode>('auto');
  const callLangModeRef = useRef<CallLanguageMode>('auto');

  // Web Speech API controller (STT only — Auto mode, NO hardcoded en-US, NO browser speechSynthesis)
  const speechSyncRef = useRef<SpeechSyncController>(new SpeechSyncController(''));
  const fallbackRecorderRef = useRef<VoiceFallbackRecorderController>(
    new VoiceFallbackRecorderController()
  );
  const voiceModeRef = useRef<'speech_recognition' | 'manual_fallback'>('speech_recognition');
  const fallbackAudioRef = useRef<HTMLAudioElement | null>(null);
  const fallbackAudioObjectUrlRef = useRef<string | null>(null);
  const fallbackAudioBufferSourceRef = useRef<AudioBufferSourceNode | null>(null);
  const ttsQueueRef = useRef<ReturnType<typeof createTtsQueuePlayer> | null>(null);
  const lastTtsErrorRef = useRef<string | null>(null);
  const activeTtsAbortRef = useRef<AbortController | null>(null);
  const [lastLlmProvider, setLastLlmProvider] = useState<string>('');
  const [lastTtsProvider, setLastTtsProvider] = useState<TtsProviderUsed>('none');
  const lastTranscriptRef = useRef<string>('');
  const practiceLanguageVersionRef = useRef<number>(0);
  const lastVoiceTranscriptRef = useRef<{ text: string; at: number } | null>(null);
  const lastAiReplyRef = useRef<{
    text: string;
    lang: string;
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
    memoryEnabledRef.current = memoryEnabled;
  }, [memoryEnabled]);

  useEffect(() => {
    subtitlesEnabledRef.current = subtitlesEnabled;
  }, [subtitlesEnabled]);

  const hydrateServerBilling = useCallback((data: Record<string, unknown> | null | undefined) => {
    if (!data || typeof data !== 'object') return;
    const serverBal = data.balance as
      | {
          freeSecondsRemaining?: unknown;
          freeSeconds?: unknown;
          freeSecondsLeft?: unknown;
          paidSecondsRemaining?: unknown;
          paidSeconds?: unknown;
          paidSecondsLeft?: unknown;
          secondsUntilDailyReset?: unknown;
        }
      | undefined;

    const rawFree =
      typeof serverBal?.freeSecondsRemaining === 'number'
        ? serverBal.freeSecondsRemaining
        : typeof serverBal?.freeSeconds === 'number'
          ? serverBal.freeSeconds
          : typeof serverBal?.freeSecondsLeft === 'number'
            ? serverBal.freeSecondsLeft
            : typeof data.freeSeconds === 'number'
              ? data.freeSeconds
              : null;
    if (rawFree !== null && Number.isFinite(rawFree)) {
      const nextFree = Math.max(0, Math.floor(rawFree));
      freeSecondsRef.current = nextFree;
      setFreeSecondsRemaining(nextFree);
    }

    const rawPaid =
      typeof serverBal?.paidSecondsRemaining === 'number'
        ? serverBal.paidSecondsRemaining
        : typeof serverBal?.paidSeconds === 'number'
          ? serverBal.paidSeconds
          : typeof serverBal?.paidSecondsLeft === 'number'
            ? serverBal.paidSecondsLeft
            : typeof data.paidSeconds === 'number'
              ? data.paidSeconds
              : null;
    if (rawPaid !== null && Number.isFinite(rawPaid)) {
      const nextPaid = Math.max(0, Math.floor(rawPaid));
      paidSecondsRef.current = nextPaid;
      setPaidSecondsRemaining(nextPaid);
    }

    const rawReset =
      typeof serverBal?.secondsUntilDailyReset === 'number'
        ? serverBal.secondsUntilDailyReset
        : typeof data.secondsUntilDailyReset === 'number'
          ? data.secondsUntilDailyReset
          : null;
    if (rawReset !== null && Number.isFinite(rawReset)) {
      setSecondsUntilDailyReset(Math.max(0, Math.floor(rawReset)));
    }

    if (Array.isArray(data.payments)) {
      setPayments(data.payments as PaymentHistoryItem[]);
    }
    if (Array.isArray(data.minuteLedger)) {
      setMinuteLedger(data.minuteLedger as MinuteLedgerItem[]);
    } else if (Array.isArray(data.balanceHistory)) {
      setMinuteLedger(data.balanceHistory as MinuteLedgerItem[]);
    }
  }, []);

  const persistLocalSnapshot = useCallback(() => {
    if (!stateHydratedRef.current) return;
    // STRICT: Only UI preferences & memory hints live in localStorage.
    // Balances, limits, payments, and ledger remain server-only; chat history lives in IndexedDB.
    saveLocalUserState({
      userId: identityRef.current.userId,
      telegram_user_id: identityRef.current.telegramUserId ?? null,
      memories: memoriesRef.current,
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
    memories,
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

      const hadUnsynced = hasUnsyncedStateRef.current;
      if (!options?.force && !options?.sessionAction && !hadUnsynced) {
        return;
      }

      hasUnsyncedStateRef.current = false;
      lastD1FlushAtRef.current = Date.now();

      const flushPayload = {
        userId: id.userId,
        telegramUserId: id.telegramUserId,
        tgInitData: id.tgInitData,
        sessionToken: id.sessionToken,
        tzOffsetMinutes: id.tzOffsetMinutes,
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
        if (Array.isArray(data?.memories) && data.memories.length > 0) {
          memoriesRef.current = data.memories as MemoryFact[];
          setMemories(data.memories as MemoryFact[]);
        }
        if (typeof data?.lastTopic === 'string' && data.lastTopic) {
          lastTopicRef.current = data.lastTopic;
        }
      } catch {
        if (hadUnsynced) {
          hasUnsyncedStateRef.current = true;
        }
      }
    },
    [persistLocalSnapshot]
  );

  const refreshServerBillingState = useCallback(async () => {
    const id = identityRef.current;
    if (!id.sessionToken && !id.tgInitData && !id.telegramUserId) return null;
    setBillingRefreshing(true);
    try {
      const stateRes = await fetch(
        `/api/user-state?telegram_user_id=${encodeURIComponent(
          id.telegramUserId || ''
        )}&userId=${encodeURIComponent(id.userId)}&tgInitData=${encodeURIComponent(
          id.tgInitData
        )}&first_name=${encodeURIComponent(
          id.firstName || ''
        )}&tzOffsetMinutes=${id.tzOffsetMinutes}`,
        {
          headers: id.sessionToken ? { 'x-nova-session': id.sessionToken } : undefined,
          signal: AbortSignal.timeout(8000),
        }
      );
      if (!stateRes.ok) return null;
      const data = (await stateRes.json().catch(() => null)) as Record<string, unknown> | null;
      if (data) {
        hydrateServerBilling(data);
      }
      return data;
    } catch {
      return null;
    } finally {
      setBillingRefreshing(false);
    }
  }, [hydrateServerBilling]);

  const flushUsageTick = useCallback(
    async (options?: { isUnloading?: boolean; force?: boolean }) => {
      const elapsed = Math.floor(pendingCallSecondsRef.current);
      if (elapsed <= 0) return;
      if (tickInFlightRef.current && !options?.isUnloading && !options?.force) return;
      const id = identityRef.current;
      if (!id.sessionToken && !id.tgInitData && !id.telegramUserId) return;

      pendingCallSecondsRef.current = 0;
      const payload = JSON.stringify({
        userId: id.userId,
        telegram_user_id: id.telegramUserId,
        tgInitData: id.tgInitData,
        elapsedSeconds: elapsed,
        tzOffsetMinutes: id.tzOffsetMinutes,
      });

      if (options?.isUnloading) {
        try {
          void fetch('/api/usage/tick', {
            method: 'POST',
            keepalive: true,
            headers: {
              'Content-Type': 'application/json',
              ...(id.sessionToken ? { 'x-nova-session': id.sessionToken } : {}),
            },
            body: payload,
          });
        } catch {
          // ignore unload errors
        }
        return;
      }

      tickInFlightRef.current = true;
      try {
        const res = await fetch('/api/usage/tick', {
          method: 'POST',
          keepalive: true,
          headers: {
            'Content-Type': 'application/json',
            ...(id.sessionToken ? { 'x-nova-session': id.sessionToken } : {}),
          },
          body: payload,
        });
        if (!res.ok) {
          pendingCallSecondsRef.current += elapsed;
          return;
        }
        const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        if (data) {
          hydrateServerBilling(data);
        }
      } catch {
        pendingCallSecondsRef.current += elapsed;
      } finally {
        tickInFlightRef.current = false;
      }
    },
    [hydrateServerBilling]
  );

  const stopFallbackAudioElement = useCallback(() => {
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

  const stopFallbackAudio = useCallback(() => {
    if (activeTtsAbortRef.current) {
      activeTtsAbortRef.current.abort();
      activeTtsAbortRef.current = null;
    }
    ttsQueueRef.current?.cancelAll();
    stopNoRobotSpeech();
    stopFallbackAudioElement();
  }, [stopFallbackAudioElement]);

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
        hasUnsyncedStateRef.current;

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
        void flushUsageTick({ isUnloading });
        void flushBufferedUserState({
          isUnloading,
          ...(hadServerSession ? { sessionAction: 'stop' as const } : {}),
          force: hadServerSession,
        });
      }
    },
    [applyEmotionState, flushBufferedUserState, flushUsageTick, releaseActiveMicStream, stopFallbackAudio]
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
        totalSecondsRemaining: freeSecondsRef.current + paidSecondsRef.current,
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
      hydrateServerBilling(data);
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

      // Fast non-blocking pre-flight probe of AI keys & fastest free models
      void fetch('/api/models/check').catch(() => {});

      stateHydratedRef.current = true;
      setSessionReady(true);
    };

    const sessionPromise = initSession().catch(() => {
      if (cachedLocal) {
        if (cachedLocal.history.length > 0) {
          historyRef.current = cachedLocal.history;
          setHistory(cachedLocal.history);
        }
        if (cachedLocal.memories.length > 0) {
          memoriesRef.current = cachedLocal.memories;
          setMemories(cachedLocal.memories);
        }
        lastTopicRef.current = cachedLocal.lastTopic ?? null;
        setMemoryEnabled(Boolean(cachedLocal.settings.memoryEnabled));
        setSubtitlesEnabled(Boolean(cachedLocal.settings.subtitlesEnabled));
      }
      stateHydratedRef.current = true;
      setSessionReady(true);
    });
    sessionReadyPromiseRef.current = sessionPromise;

    return () => {
      if (micToastTimerRef.current !== null) {
        window.clearTimeout(micToastTimerRef.current);
        micToastTimerRef.current = null;
      }
      stopAllAudioPipeline({ isUnloading: true });
    };
  }, [applyEmotionState, hydrateServerBilling, stopAllAudioPipeline]);

  // Query browser microphone permission status passively on mount
  useEffect(() => {
    void queryMicPermissionState().then(setMicPermission);
  }, []);

  // Periodic state sync while active/idle
  useEffect(() => {
    const syncTimer = window.setInterval(() => {
      if (!stateHydratedRef.current) return;
      if (!hasUnsyncedStateRef.current) return;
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
          if (hasUnsyncedStateRef.current) {
            void flushBufferedUserState();
          }
        } else if (hasOpenMicHardware() || hasUnsyncedStateRef.current) {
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

  // Active call state keeps Stop & Mute/Resume visible
  const isMicActive =
    isActiveRef.current &&
    status !== 'idle' &&
    status !== 'stopped' &&
    status !== 'error';

  const isCallLoopLive =
    isActiveRef.current &&
    (status === 'listening' ||
      status === 'thinking' ||
      status === 'processing' ||
      status === 'speaking' ||
      (status === 'manual_fallback' && (fallbackRecording || inFlightVoiceTurnRef.current)));

  // Automatically pause microphone if user remains silent for more than 30 seconds while listening
  useEffect(() => {
    if (!isCallLoopLive) {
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
          'Paused listening after a quiet spell — tap the mic whenever you are ready.'
        );
      }
    }, 500);

    return () => window.clearInterval(silenceCheckInterval);
  }, [isCallLoopLive, showMicPermissionToast, stopAllAudioPipeline]);

  // Live 1s countdown & periodic server sync during active voice call (server is source of truth)
  useEffect(() => {
    if (!isCallLoopLive) return;

    const timer = window.setInterval(() => {
      if (!isActiveRef.current) return;
      const { nextBalance, deductedSeconds, exhausted } = deductUsageSeconds(
        {
          userId: identityRef.current.userId,
          lastResetDate: '',
          freeSecondsRemaining: freeSecondsRef.current,
          paidSecondsRemaining: paidSecondsRef.current,
        },
        1
      );
      if (deductedSeconds > 0) {
        freeSecondsRef.current = nextBalance.freeSecondsRemaining;
        paidSecondsRef.current = nextBalance.paidSecondsRemaining;
        setFreeSecondsRemaining(nextBalance.freeSecondsRemaining);
        setPaidSecondsRemaining(nextBalance.paidSecondsRemaining);
        pendingCallSecondsRef.current += deductedSeconds;
      }
      if (pendingCallSecondsRef.current >= 15) {
        void flushUsageTick();
      }
      if (exhausted) {
        stopAllAudioPipeline();
        showMicPermissionToast('Your voice minutes are used up — tap Buy Minutes to continue.');
        setStarsModalOpen(true);
      }
    }, 1000);

    return () => window.clearInterval(timer);
  }, [flushUsageTick, isCallLoopLive, showMicPermissionToast, stopAllAudioPipeline]);

  // Tick down the 24h free daily allowance reset indicator smoothly
  useEffect(() => {
    if (secondsUntilDailyReset === null) return;
    if (secondsUntilDailyReset <= 0) {
      void refreshServerBillingState();
      return;
    }
    const resetTimer = window.setTimeout(() => {
      setSecondsUntilDailyReset((prev) => (prev !== null ? Math.max(0, prev - 1) : null));
    }, 1000);
    return () => window.clearTimeout(resetTimer);
  }, [refreshServerBillingState, secondsUntilDailyReset]);

  const playServerAudioBytes = useCallback(
    async (
      audioBytes: ArrayBuffer,
      mimeType = 'audio/mpeg',
      shouldContinue?: () => boolean,
      onProgress?: (progress: number) => void
    ): Promise<boolean> => {
      if (!audioBytes || audioBytes.byteLength === 0 || (shouldContinue && !shouldContinue())) {
        return false;
      }
      try {
        stopFallbackAudioElement();
        speechSyncRef.current.setExternalSpeaking(true);
        const blob = new Blob([audioBytes], { type: mimeType || 'audio/mpeg' });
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
            // Fall through to AudioContext buffer decoding of the exact same MP3 bytes
          }
        }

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
        const audioBuffer = await ctx.decodeAudioData(audioBytes.slice(0));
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
        stopFallbackAudioElement();
      }
    },
    [stopFallbackAudioElement]
  );

  // Single FIFO TTS queue player shared across voice call, replay, and Chat Listen
  if (!ttsQueueRef.current) {
    ttsQueueRef.current = createTtsQueuePlayer({
      fetchMp3: fetchEdgeTtsMp3,
      playMp3: ({ mp3Bytes, shouldContinue, onProgress }) =>
        playServerAudioBytes(mp3Bytes, 'audio/mpeg', shouldContinue, onProgress),
      stopCurrentPlayback: stopFallbackAudioElement,
    });
  }

  // Silent live-voice cache warmup on start (no audio played)
  useEffect(() => {
    void warmupLiveVoices();
  }, []);

  const tryPlayServerTtsFallback = useCallback(
    async (
      text: string,
      language: string,
      _emotion?: string | null,
      shouldContinue?: () => boolean,
      onProgress?: (progress: number) => void,
      signal?: AbortSignal
    ): Promise<boolean> => {
      lastTtsErrorRef.current = null;
      setSubtitleTtsError(null);

      // Cancel any previous in-flight TTS fetch cleanly
      if (activeTtsAbortRef.current) {
        activeTtsAbortRef.current.abort();
      }
      const localAbort = new AbortController();
      activeTtsAbortRef.current = localAbort;
      const forwardAbort = () => localAbort.abort();
      signal?.addEventListener('abort', forwardAbort, { once: true });

      const workerUrl = resolveDefaultNovattsWorkerUrl(getOptionalTtsWorkerUrl());

      try {
        const result = await speakWithInstantFallback(text, {
          lang: language || undefined,
          workerUrl,
          timeoutMs: DEFAULT_FETCH_TIMEOUT_MS,
          signal: localAbort.signal,
          shouldContinue: () =>
            !localAbort.signal.aborted && (shouldContinue ? shouldContinue() : true),
          playMp3: ({ mp3Bytes, contentType, shouldContinue: keepGoing, onProgress: onChunkProgress }) =>
            playServerAudioBytes(mp3Bytes, contentType || 'audio/mpeg', keepGoing, onChunkProgress),
          onProgress,
          onSpeakingStart: () => {
            // Pause microphone / recognition while server audio or browser speechSynthesis talks
            speechSyncRef.current.setExternalSpeaking(true);
          },
          onSpeakingEnd: () => {
            speechSyncRef.current.setExternalSpeaking(false);
          },
          onProviderUsed: (provider, meta) => {
            setLastTtsProvider(provider);
            console.info('[NOVA CASCADE] TTS', {
              provider,
              lang: meta?.lang || language || 'auto',
              voice: meta?.voiceName,
            });
          },
        });

        if (result.played) {
          setSubtitleTtsError(null);
          lastTtsErrorRef.current = null;
          return true;
        }
        return false;
      } finally {
        speechSyncRef.current.setExternalSpeaking(false);
        if (
          !localAbort.signal.aborted &&
          isActiveRef.current &&
          statusRef.current !== 'muted' &&
          statusRef.current !== 'paused' &&
          statusRef.current !== 'microphone_busy'
        ) {
          speechSyncRef.current.resumeRecognition();
        }
        signal?.removeEventListener('abort', forwardAbort);
        if (activeTtsAbortRef.current === localAbort) {
          activeTtsAbortRef.current = null;
        }
      }
    },
    [playServerAudioBytes]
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
      // All voice synthesis goes exclusively through the single /api/tts Edge Neural MP3 FIFO queue
      const shouldGenerateServerVoice = false;

      let data: Record<string, any> = {};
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
            lockedLanguage: requestLockedLang,
            practiceLanguage: requestLockedLang,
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
          }),
        });
      } catch (fetchErr) {
        if (
          myTurnSeq !== turnSeqRef.current ||
          (fetchErr instanceof DOMException && fetchErr.name === 'AbortError' && turnAbort.signal.aborted && !isActiveRef.current)
        ) {
          return null;
        }
        const fallbackLine = formatNovaNotice('connection_glitch', 'en-US');
        setSubtitleText(fallbackLine);
        setSubtitleTtsError(fallbackLine);
        showMicPermissionToast(fallbackLine);
        if (payload.fromVoiceSession && isActiveRef.current) {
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

      if (!res.ok || data.ok === false || (typeof data.reply === 'string' && !data.reply.trim() && !data.ignored)) {
        const fallbackLine =
          res.status === 401
            ? formatNovaNotice('session_expired', 'en-US')
            : typeof data.error === 'string' && data.error.trim()
              ? data.error.trim()
              : formatNovaNotice('connection_glitch', 'en-US');
        setSubtitleText(fallbackLine);
        setSubtitleTtsError(fallbackLine);
        showMicPermissionToast(fallbackLine);
        if (payload.fromVoiceSession && isActiveRef.current) {
          dispatchVoiceEvent({ type: 'AI_TURN_FAILED' });
          applyEmotionState('activelistening');
        } else if (!isActiveRef.current) {
          dispatchVoiceEvent({ type: 'STOP_SESSION' });
          applyEmotionState('friendlysmile');
        }
        return null;
      }

      if (data.ignored) {
        if (isActiveRef.current) {
          dispatchVoiceEvent({ type: 'AI_TURN_FAILED' });
          applyEmotionState('activelistening');
        } else {
          dispatchVoiceEvent({ type: 'STOP_SESSION' });
          applyEmotionState('friendlysmile');
        }
        return null;
      }

      if (myTurnSeq !== turnSeqRef.current) {
        return null;
      }

      hydrateServerBilling(data);
      if (typeof data.lastTopic === 'string' && data.lastTopic) {
        lastTopicRef.current = data.lastTopic;
      }
      // Permanent device-only history: append completed turn to IndexedDB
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
      const providerUsed =
        data.diagnostics?.providerUsed || data.diagnostics?.provider || data.provider || 'gemini';
      const modelUsed = data.diagnostics?.modelUsed || 'gemini-3.1-flash-lite';
      const llmLatencyMs =
        typeof data.diagnostics?.llmLatencyMs === 'number' ? data.diagnostics.llmLatencyMs : 0;
      const detectedLang = toShortVoiceLang(replyLang);
      setLastLlmProvider(String(providerUsed));
      console.info('[NOVA TURN]', { providerUsed, modelUsed, latencyMs: llmLatencyMs, detectedLang });

      if (data.reply) {
        lastAiReplyRef.current = {
          text: data.reply,
          lang: replyLang,
          emotionId: resolvedPrimaryId,
        };
        setSubtitleNeedsTapToHear(false);
        setSubtitleTtsError(null);
        setCanReplaySubtitle(true);
        setSubtitleProgress(0);
        setSubtitleText(data.reply);
      }

      const shouldAwaitPlayback = payload.awaitPlayback !== false;
      const shouldSpeakOutLoud = Boolean(payload.fromVoiceSession);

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

          // Single FIFO Edge Neural TTS MP3 player (/api/tts) — zero browser speechSynthesis fallback
          if (canKeepPlaying()) {
            const playedServer = await tryPlayServerTtsFallback(
              data.reply,
              replyLang,
              resolvedPrimaryId,
              canKeepPlaying,
              handleSubtitleAndEmotionProgress
            );
            if (playedServer && voiceSessionSeqRef.current === turnSessionSeq && turnSeqRef.current === myTurnSeq) {
              setSubtitleNeedsTapToHear(false);
              setSubtitleTtsError(null);
              return;
            }
          }

          if (voiceSessionSeqRef.current === turnSessionSeq && turnSeqRef.current === myTurnSeq) {
            setSubtitleNeedsTapToHear(false);
            setSubtitleTtsError(null);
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
      hydrateServerBilling,
      showMicPermissionToast,
      stopFallbackAudio,
      tryPlayServerTtsFallback,
    ]
  );

  const startVoiceSessionOnServer = useCallback(async (mySeq: number) => {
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
        if (startRes.ok) {
          activeServerSessionStartedRef.current = true;
        }
      } catch {
        // Proceed cleanly even offline
      }
    }
  }, []);

  const startVoiceConversation = useCallback(async () => {
    dismissMicToast();
    if (
      stateHydratedRef.current &&
      !canActivateMicrophone({
        freeSecondsRemaining: freeSecondsRef.current,
        paidSecondsRemaining: paidSecondsRef.current,
      })
    ) {
      showMicPermissionToast('Your voice minutes are used up — tap Buy Minutes to continue.');
      setStarsModalOpen(true);
      return;
    }
    // Unlock AudioContext + shared <audio> element synchronously inside user tap gesture (no speechSynthesis)
    speechSyncRef.current.unlockAudioOnTap();
    releaseActiveMicStream();
    fallbackRecorderRef.current.cancel();
    setFallbackRecording(false);

    // Pre-check available free AI models before active voice call
    void fetch('/api/models/check').catch(() => {});

    const mySeq = ++voiceSessionSeqRef.current;
    hasFlushedUnloadRef.current = false;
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
          'Hands-free mic unavailable here — tap the button below to talk.'
        );
        void startVoiceSessionOnServer(mySeq);
        return;
      }
      stopAllAudioPipeline({ skipServerStop: true });
      syncStatus('idle');
      showMicPermissionToast(formatNovaNotice('dictation_unsupported', 'en-US'));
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
        if (hasUnsyncedStateRef.current) {
          void flushBufferedUserState();
        }
        showMicPermissionToast('Mic paused — tap Resume to keep chatting with me.');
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
        lastTranscriptRef.current = cleanText;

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
          code === 'not-allowed'
            ? formatNovaNotice('mic_blocked', 'en-US')
            : code === 'network'
              ? formatNovaNotice('connection_glitch', 'en-US')
              : formatNovaNotice('mic_busy', 'en-US')
        );
      },
    });

    if (!startedRecognition && !isActiveRef.current) {
      releaseActiveMicStream();
      return;
    }

    await startVoiceSessionOnServer(mySeq);
  }, [
    applyEmotionState,
    dismissMicToast,
    dispatchVoiceEvent,
    flushBufferedUserState,
    releaseActiveMicStream,
    runTurnRequest,
    showMicPermissionToast,
    startVoiceSessionOnServer,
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
        totalSecondsRemaining: freeSecondsRef.current + paidSecondsRef.current,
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
        if (isActiveRef.current && voiceSessionSeqRef.current === mySeq) {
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
      speechSyncRef.current.unlockAudioOnTap();
      dismissMicToast();
      releaseActiveMicStream();
      silenceTrackerRef.current.reset();
      silenceTrackerRef.current.onVoiceActivity();
      dispatchVoiceEvent({
        type: cur === 'muted' ? 'UNMUTE_MIC' : 'RESUME_MIC',
        totalSecondsRemaining: freeSecondsRef.current + paidSecondsRef.current,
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
    if (hasUnsyncedStateRef.current) {
      void flushBufferedUserState();
    }
  }, [
    applyEmotionState,
    dismissMicToast,
    dispatchVoiceEvent,
    flushBufferedUserState,
    releaseActiveMicStream,
    stopFallbackAudio,
  ]);

  const handleToggleMic = useCallback(() => {
    if (!sessionReady || !stateHydratedRef.current) return;
    if (isMicActive || isActiveRef.current) {
      stopAllAudioPipeline();
    } else if (statusRef.current === 'speaking') {
      speechSyncRef.current.cancelSynthesis();
      setAudioLevel(0);
      syncStatus('idle');
      applyEmotionState(getPersonalityArchetypeSpec(personalityArchetypeRef.current).idleEmotion);
    } else {
      if (
        !canActivateMicrophone({
          freeSecondsRemaining: freeSecondsRef.current,
          paidSecondsRemaining: paidSecondsRef.current,
        })
      ) {
        showMicPermissionToast('Your voice minutes are used up — tap Buy Minutes to continue.');
        setStarsModalOpen(true);
        return;
      }
      speechSyncRef.current.unlockAudioOnTap();
      void startVoiceConversation();
    }
  }, [
    applyEmotionState,
    isMicActive,
    sessionReady,
    showMicPermissionToast,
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

    const played = await tryPlayServerTtsFallback(
      replyText,
      replayLang,
      replayEmotionId,
      () => voiceSessionSeqRef.current === mySeq,
      onReplayProgress
    );

    if (!played && voiceSessionSeqRef.current === mySeq) {
      setSubtitleNeedsTapToHear(true);
      setSubtitleTtsError(lastTtsErrorRef.current || 'TTS error: ERR');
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
            lockedLanguage: lockedLanguageRef.current,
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
          lockedLanguage?: string;
          emotionId?: string;
          error?: string;
          diagnostics?: {
            providerUsed?: string;
            modelUsed?: string;
            llmLatencyMs?: number;
          };
          memories?: MemoryFact[];
        } | null;

        if (!res.ok || data?.ok === false || !data?.reply) {
          const errText =
            data?.error || formatNovaNotice('connection_glitch', 'en-US');
          setChatError(errText);
          startChatCooldown(2);
          return false;
        }

        hydrateServerBilling(data as Record<string, unknown>);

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
        if (Array.isArray(data.memories) && data.memories.length > 0) {
          memoriesRef.current = data.memories;
          setMemories(data.memories);
        }
        const nextLocked = data.lockedLanguage || replyLang;
        lockedLanguageRef.current = nextLocked;
        setLockedLanguage(nextLocked);
        persistLocalSnapshot();

        const providerUsed = data.diagnostics?.providerUsed || 'gemini';
        const modelUsed = data.diagnostics?.modelUsed || 'gemini-3.1-flash-lite';
        const latencyMs =
          typeof data.diagnostics?.llmLatencyMs === 'number'
            ? data.diagnostics.llmLatencyMs
            : Date.now() - t0;
        const detectedLang = toShortVoiceLang(replyLang);
        setLastLlmProvider(String(providerUsed));
        console.info('[NOVA Chat Turn]', { providerUsed, modelUsed, latencyMs, detectedLang });

        startChatCooldown(2);
        return true;
      } catch {
        setChatError(formatNovaNotice('connection_glitch', 'en-US'));
        startChatCooldown(2);
        return false;
      } finally {
        setChatSending(false);
      }
    },
    [chatCooldownSec, chatSending, hydrateServerBilling, persistLocalSnapshot, startChatCooldown]
  );

  const handleClearDeviceHistory = useCallback(() => {
    stopFallbackAudio();
    historyRef.current = [];
    setHistory([]);
    lastTopicRef.current = null;
    void clearChatMessagesInDb();
    persistLocalSnapshot();
  }, [persistLocalSnapshot, stopFallbackAudio]);

  const dailyAccent = useMemo(() => getNovaDailyAccent('en-US'), []);

  return (
    <main
      className="relative w-full h-[100dvh] overflow-hidden bg-[#05070a]"
      data-session-ready={String(sessionReady)}
      data-voice-status={status}
      data-voice-state={voiceState}
      data-voice-init-phase={voiceInitPhase}
      data-mic-permission={micPermission}
      data-tts-engine="nova-tts-worker"
      data-tts-voice={DEFAULT_MULTILINGUAL_TTS_VOICE}
      data-llm-provider={lastLlmProvider}
      data-tts-provider={lastTtsProvider}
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
      {/* Full-screen live NOVA photo/emotion background */}
      <NovaVideoStage
        emotionId={emotionId}
        isSpeaking={status === 'speaking'}
        isListening={status === 'listening'}
        transitionMs={activeProsody.videoTransitionMs}
        playbackRate={activeProsody.videoPlaybackRate}
        preloadEmotions={preloadEmotions}
      />

      {/* Top-Left server countdown timer, limits, Buy Minutes, History & clean Auto / RU / EN switcher */}
      <div className="fixed top-[max(0.85rem,calc(env(safe-area-inset-top)+0.55rem))] left-3 sm:left-6 z-20 flex flex-col items-start gap-2 pointer-events-none max-w-[calc(100vw-1.5rem)]">
        <TopTimerBar
          freeSecondsRemaining={freeSecondsRemaining}
          paidSecondsRemaining={paidSecondsRemaining}
          secondsUntilDailyReset={secondsUntilDailyReset}
          isCallActive={isCallLoopLive}
          onBuyMinutes={() => setStarsModalOpen(true)}
          onOpenHistory={() => {
            setBillingDrawerOpen(true);
            void refreshServerBillingState();
          }}
        />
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
                    lastTranscript: lastTranscriptRef.current,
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
                  if (isActiveRef.current && statusRef.current === 'listening') {
                    speechSyncRef.current.pauseRecognition('RECOVERING');
                    window.setTimeout(() => {
                      if (isActiveRef.current && statusRef.current === 'listening') {
                        speechSyncRef.current.resumeRecognition(nextLang);
                      }
                    }, 180);
                  }
                }}
                className={`min-h-[30px] px-2.5 sm:px-3 rounded-full text-[11px] font-semibold tracking-wide transition-all cursor-pointer ${
                  active
                    ? 'bg-emerald-400/22 text-emerald-100 border border-emerald-300/45'
                    : 'text-white/65 hover:text-white border border-transparent'
                }`}
              >
                {label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Subtle Top-Right Daily Nova Greeting Accent (English UI) */}
      <div
        data-testid="nova-daily-accent"
        className="fixed top-[max(0.85rem,calc(env(safe-area-inset-top)+0.55rem))] right-3 sm:right-6 z-20 max-w-[min(46vw,240px)] pointer-events-none hidden sm:flex flex-col items-end text-right gap-1.5"
      >
        <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-black/52 backdrop-blur-xl border border-emerald-300/25 shadow-[0_6px_18px_rgba(0,0,0,0.4)]">
          <Sparkles className="w-3 h-3 text-[#34FF8A] shrink-0" aria-hidden="true" />
          <span className="text-[10px] font-semibold tracking-wide text-[#d6ffe6] uppercase">
            {dailyAccent.moodBadge}
          </span>
        </div>
        <p className="text-[11px] font-medium text-white/80 drop-shadow-[0_2px_6px_rgba(0,0,0,0.9)] leading-snug">
          {dailyAccent.greeting}
        </p>
      </div>

      {/* Compact Nova-style warm notice toast */}
      {micPermissionToast && (
        <div
          role="alert"
          aria-live="assertive"
          data-testid="mic-permission-toast"
          className="fixed top-[max(4.5rem,calc(env(safe-area-inset-top)+3.75rem))] sm:top-5 inset-x-4 z-30 mx-auto max-w-md flex items-center justify-between gap-2.5 px-4 py-2.5 rounded-xl bg-[#071812]/92 backdrop-blur-xl border border-emerald-300/40 text-emerald-50 text-xs sm:text-sm font-medium shadow-[0_12px_32px_rgba(0,0,0,0.65)]"
        >
          <span className="leading-snug flex-1">{micPermissionToast}</span>
          <button
            type="button"
            onClick={dismissMicToast}
            aria-label="Dismiss notice"
            data-testid="dismiss-mic-toast-button"
            className="w-8 h-8 rounded-full bg-white/10 hover:bg-white/20 text-white/80 hover:text-white inline-flex items-center justify-center transition-colors cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>
      )}

      {/* Voice Mode: Bright green high-contrast subtitles + centered microphone button */}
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
        disabled={!sessionReady}
        onToggleMic={handleToggleMic}
        onToggleMute={handleToggleMute}
      />

      {/* Fixed Bottom-Right Chat button (safe-area aware, clears bottom call dock) */}
      {!chatDrawerOpen && !starsModalOpen && !billingDrawerOpen && (
        <button
          type="button"
          onClick={() => {
            setChatError(null);
            setChatDrawerOpen(true);
          }}
          aria-label="Chat"
          data-testid="bottom-right-chat-button"
          className="fixed z-30 right-[max(1rem,env(safe-area-inset-right))] bottom-[max(1.75rem,calc(env(safe-area-inset-bottom)+0.75rem))] min-h-[46px] px-4 py-2.5 rounded-full bg-[#09121e]/82 hover:bg-emerald-400/20 active:scale-[0.96] backdrop-blur-xl border border-emerald-300/45 text-[#f0fff6] text-sm font-semibold tracking-wide flex items-center gap-2 whitespace-nowrap transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-300 shadow-[0_10px_28px_rgba(0,0,0,0.6),0_0_20px_rgba(52,255,138,0.18)]"
        >
          <MessageCircle className="w-4.5 h-4.5 text-[#34FF8A] shrink-0" aria-hidden="true" />
          <span>Chat</span>
        </button>
      )}

      {/* Minimalist text Chat drawer sharing IndexedDB history & AI-keys-only TTS (Aoede) */}
      <ChatDrawer
        open={chatDrawerOpen}
        messages={history}
        isSending={chatSending}
        cooldownRemainingSec={chatCooldownSec}
        errorMessage={chatError}
        preferredLang={lockedLanguage ?? nativeLanguage}
        lastLlmProvider={lastLlmProvider}
        lastTtsProvider={lastTtsProvider}
        onClose={() => {
          stopFallbackAudio();
          speechSyncRef.current.endDictation();
          setChatDrawerOpen(false);
        }}
        onSendMessage={handleSendChatMessage}
        onClearHistory={handleClearDeviceHistory}
        onDismissError={() => setChatError(null)}
        onBeforeStartDictation={async () => {
          stopFallbackAudio();
          speechSyncRef.current.beginDictation();
          // Yield a short tick so Android WebView releases the call mic before one-shot dictation starts
          await new Promise((resolve) => window.setTimeout(resolve, 60));
        }}
        onAfterStopDictation={() => {
          speechSyncRef.current.endDictation();
        }}
        onServerTtsFallback={async (text, lang, signal) => {
          await tryPlayServerTtsFallback(
            text,
            resolveStrictTtsLanguageFromText(text) || lang,
            null,
            () => !signal.aborted,
            undefined,
            signal
          );
          return { ok: true };
        }}
      />

      {/* Server-backed Billing, Limits & Usage History drawer */}
      <BillingHistoryDrawer
        open={billingDrawerOpen}
        freeSecondsRemaining={freeSecondsRemaining}
        paidSecondsRemaining={paidSecondsRemaining}
        secondsUntilDailyReset={secondsUntilDailyReset}
        payments={payments}
        minuteLedger={minuteLedger}
        isRefreshing={billingRefreshing}
        onClose={() => setBillingDrawerOpen(false)}
        onRefresh={() => void refreshServerBillingState()}
        onBuyMinutes={() => {
          setBillingDrawerOpen(false);
          setStarsModalOpen(true);
        }}
      />

      {/* Real Telegram Stars (XTR) payment modal */}
      <TelegramStarsModal
        open={starsModalOpen}
        userId={identityRef.current.userId}
        telegramUserId={identityRef.current.telegramUserId}
        tgInitData={identityRef.current.tgInitData}
        sessionToken={identityRef.current.sessionToken}
        tzOffsetMinutes={identityRef.current.tzOffsetMinutes}
        paidSecondsRemaining={paidSecondsRemaining}
        preferredLang="en-US"
        onClose={() => setStarsModalOpen(false)}
        onPaymentConfirmed={(nextPaidSeconds) => {
          const safePaid = Math.max(0, Math.floor(nextPaidSeconds));
          paidSecondsRef.current = safePaid;
          setPaidSecondsRemaining(safePaid);
          void refreshServerBillingState();
        }}
      />

      {/* Global tactile ripple animation on tap */}
      <TapRippleOverlay />
    </main>
  );
}
