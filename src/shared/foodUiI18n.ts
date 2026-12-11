import { normalizeToBcp47 } from './languageLock';

export function resolveBaseLanguage(lang?: string | null): string {
  const norm = normalizeToBcp47(lang);
  if (norm) return norm.split('-')[0].toLowerCase();
  const raw = (lang || '').trim().toLowerCase();
  if (!raw) return 'ru';
  return raw.split(/[-_]/)[0] || 'ru';
}

export function resolveFoodUiLanguage(lang?: string | null): string {
  return normalizeToBcp47(lang) || 'ru-RU';
}

export interface FoodUiCopy {
  mainButton: string;
  scannerTitle: string;
  scannerSubtitle: string;
  tabScanner: string;
  tabHistory: string;
  tabHistoryTitle: string;
  freeScansLabel: string;
  resetInLabel: string;
  trialDaysLeftLabel: string;
  trialEndedLabel: string;
  purchasedScansLabel: string;
  buyScansButton: string;
  outOfScansBanner: string;
  cameraButton: string;
  cameraHint: string;
  galleryButton: string;
  galleryHint: string;
  capturePhotoButton: string;
  cancelCameraButton: string;
  cameraOpeningText: string;
  cameraUnavailableFallback: string;
  fallbackCameraButton: string;
  previewTitle: string;
  previewHint: string;
  retakeButton: string;
  pickAnotherButton: string;
  confirmAnalyzeButton: string;
  analyzingButton: string;
  analyzingNote: string;
  errorTitle: string;
  errorNoDeductNote: string;
  retryButton: string;
  caloriesUnit: string;
  gramsUnit: string;
  proteinShort: string;
  fatShort: string;
  carbsShort: string;
  ingredientsTitle: string;
  tipLabel: string;
  approximateNote: string;
  newScanButton: string;
  todayLabel: string;
  yesterdayLabel: string;
  mealsCountLabel: string;
  historyEmptyTitle: string;
  historyEmptySubtitle: string;
  deleteEntryLabel: string;
  clearHistoryButton: string;
  confirmClearYes: string;
  confirmClearNo: string;
  modalCloseLabel: string;
  scanModalTitle: string;
  scanModalSubtitle: string;
  scanModalBalanceLabel: string;
  scanModalNoExpiryNote: string;
  scanModalTelegramNote: string;
  scanPack50Title: string;
  scanPack50Desc: string;
  scanPack50Cta: string;
  scanPack100Title: string;
  scanPack100Desc: string;
  scanPack100Cta: string;
  scanPopularBadge: string;
  scanPaymentWaiting: string;
  scanPaymentVerifyBtn: string;
  scanPaymentSuccess: string;
  scanPaymentFailed: string;
  scanPaymentCancelled: string;
}

const RU_COPY: FoodUiCopy = {
  mainButton: 'СКАНЕР ЕДЫ',
  scannerTitle: 'AI Сканер еды',
  scannerSubtitle: 'Настоящая камера и фотоанализ блюд',
  tabScanner: 'Сканер',
  tabHistory: 'История',
  tabHistoryTitle: 'ИСТОРИЯ МОЕГО ПИТАНИЯ',
  freeScansLabel: 'Бесплатные сканирования',
  resetInLabel: 'Сброс через',
  trialDaysLeftLabel: 'Пробный период: {days} дн.',
  trialEndedLabel: '30-дневный пробный период завершён',
  purchasedScansLabel: 'Купленные сканы',
  buyScansButton: 'Купить сканы ⭐',
  outOfScansBanner: 'Бесплатные и купленные сканы закончились. Купите пакет сканирований, они никогда не сгорают.',
  cameraButton: 'Открыть камеру',
  cameraHint: 'Задняя камера телефона',
  galleryButton: 'Выбрать из галереи',
  galleryHint: 'Загрузить готовое фото',
  capturePhotoButton: 'Сфотографировать',
  cancelCameraButton: 'Назад',
  cameraOpeningText: 'Запускаем заднюю камеру...',
  cameraUnavailableFallback: 'Живая камера недоступна в этом окне. Нажмите кнопку ниже, чтобы открыть системную камеру телефона.',
  fallbackCameraButton: 'Системная камера',
  previewTitle: 'Предпросмотр блюда',
  previewHint: 'Проверьте фото перед запуском AI-анализа',
  retakeButton: 'Переснять',
  pickAnotherButton: 'Другое фото',
  confirmAnalyzeButton: 'Анализировать блюдо',
  analyzingButton: 'Анализируем...',
  analyzingNote: 'Определяем блюдо, состав, граммовку и КБЖУ...',
  errorTitle: 'Не удалось распознать блюдо',
  errorNoDeductNote: 'Лимит сканирований не списан.',
  retryButton: 'Повторить',
  caloriesUnit: 'ккал',
  gramsUnit: 'г',
  proteinShort: 'Белки',
  fatShort: 'Жиры',
  carbsShort: 'Углеводы',
  ingredientsTitle: 'Ингредиенты',
  tipLabel: 'Совет NOVA',
  approximateNote: 'Оценка приблизительная, без точного взвешивания.',
  newScanButton: 'Сканировать ещё',
  todayLabel: 'Сегодня',
  yesterdayLabel: 'Вчера',
  mealsCountLabel: 'Приёмов',
  historyEmptyTitle: 'Дневник питания пока пуст',
  historyEmptySubtitle: 'Сфотографируйте блюдо или выберите фото из галереи — история сохранится только на вашем телефоне.',
  deleteEntryLabel: 'Удалить запись',
  clearHistoryButton: 'Очистить всё',
  confirmClearYes: 'Удалить историю',
  confirmClearNo: 'Отмена',
  modalCloseLabel: 'Закрыть',
  scanModalTitle: 'Пакеты сканирований еды',
  scanModalSubtitle: 'Оплата через официальные Telegram Stars',
  scanModalBalanceLabel: 'Ваш баланс сканов',
  scanModalNoExpiryNote: 'Купленные сканы никогда не сгорают и не сбрасываются.',
  scanModalTelegramNote: 'Сканы начисляются только после подтверждения оплаты Telegram.',
  scanPack50Title: '50 СКАНИРОВАНИЙ',
  scanPack50Desc: 'Без срока действия',
  scanPack50Cta: 'КУПИТЬ ЗА 50 ⭐',
  scanPack100Title: '100 СКАНИРОВАНИЙ',
  scanPack100Desc: 'Максимальный запас',
  scanPack100Cta: 'КУПИТЬ ЗА 100 ⭐',
  scanPopularBadge: 'ВЫГОДНО',
  scanPaymentWaiting: 'Ожидаем подтверждение оплаты от Telegram...',
  scanPaymentVerifyBtn: 'Проверить оплату',
  scanPaymentSuccess: 'Оплата подтверждена! Начислено +{scans} сканов.',
  scanPaymentFailed: 'Не удалось создать счёт Telegram Stars. Попробуйте снова.',
  scanPaymentCancelled: 'Оплата не завершена. Баланс сканов не изменился.',
};

const UZ_COPY: FoodUiCopy = {
  mainButton: 'OVQAT SKANERI',
  scannerTitle: 'AI Ovqat Skaneri',
  scannerSubtitle: 'Haqiqiy kamera va taom tahlili',
  tabScanner: 'Skaner',
  tabHistory: 'Tarix',
  tabHistoryTitle: 'MENING OVQATLANISH TARIXIM',
  freeScansLabel: 'Bepul skanlar',
  resetInLabel: 'Yangilanish',
  trialDaysLeftLabel: 'Sinov muddati: {days} kun',
  trialEndedLabel: '30 kunlik bepul sinov muddati tugadi',
  purchasedScansLabel: 'Sotib olingan skanlar',
  buyScansButton: 'Skan sotib olish ⭐',
  outOfScansBanner: 'Skanlar tugadi. Doimiy skan paketini xarid qiling — ular hech qachon kuymaydi.',
  cameraButton: 'Kamerani ochish',
  cameraHint: 'Telefonning orqa kamerasi',
  galleryButton: 'Galereyadan tanlash',
  galleryHint: 'Tayyor rasmni yuklash',
  capturePhotoButton: 'Rasmga olish',
  cancelCameraButton: 'Orqaga',
  cameraOpeningText: 'Orqa kamera ochilmoqda...',
  cameraUnavailableFallback: 'Jonli kamera ushbu oynada bloklangan. Telefon kamerasini ochish uchun quyidagi tugmani bosing.',
  fallbackCameraButton: 'Telefon kamerasi',
  previewTitle: 'Taomni tekshirish',
  previewHint: 'AI tahlilidan oldin rasmni tasdiqlang',
  retakeButton: 'Qayta olish',
  pickAnotherButton: 'Boshqa rasm',
  confirmAnalyzeButton: 'Taomni tahlil qilish',
  analyzingButton: 'Tahlil qilinmoqda...',
  analyzingNote: 'Taom nomi, tarkibi, grammi va kaloriyasi aniqlanmoqda...',
  errorTitle: 'Taomni aniqlab bo‘lmadi',
  errorNoDeductNote: 'Skan limiti yechilmadi.',
  retryButton: 'Qayta urinish',
  caloriesUnit: 'kkal',
  gramsUnit: 'g',
  proteinShort: 'Oqsil',
  fatShort: 'Yog‘',
  carbsShort: 'Uglevod',
  ingredientsTitle: 'Tarkibi',
  tipLabel: 'NOVA maslahati',
  approximateNote: 'Taxminiy baho, aniq tarozisiz.',
  newScanButton: 'Yana skanerlash',
  todayLabel: 'Bugun',
  yesterdayLabel: 'Kecha',
  mealsCountLabel: 'Taomlar',
  historyEmptyTitle: 'Ovqatlanish tarixi bo‘sh',
  historyEmptySubtitle: 'Taomni rasmga oling yoki galereyadan yuklang — tarix faqat telefoningizda saqlanadi.',
  deleteEntryLabel: 'Yozuvni o‘chirish',
  clearHistoryButton: 'Hammasini tozalash',
  confirmClearYes: 'Tarixni o‘chirish',
  confirmClearNo: 'Bekor qilish',
  modalCloseLabel: 'Yopish',
  scanModalTitle: 'Ovqat skaneri paketlari',
  scanModalSubtitle: 'Rasmiy Telegram Stars orqali to‘lov',
  scanModalBalanceLabel: 'Skanlar balansingiz',
  scanModalNoExpiryNote: 'Sotib olingan skanlar hech qachon kuymaydi.',
  scanModalTelegramNote: 'Skanlar faqat Telegram to‘lovi tasdiqlangandan keyin qo‘shiladi.',
  scanPack50Title: '50 TA SKAN',
  scanPack50Desc: 'Muddati cheksiz',
  scanPack50Cta: '50 ⭐ GA SOTIB OLISH',
  scanPack100Title: '100 TA SKAN',
  scanPack100Desc: 'Katta zaxira',
  scanPack100Cta: '100 ⭐ GA SOTIB OLISH',
  scanPopularBadge: 'TEJAMKOR',
  scanPaymentWaiting: 'Telegram to‘lov tasdig‘i kutilmoqda...',
  scanPaymentVerifyBtn: 'To‘lovni tekshirish',
  scanPaymentSuccess: 'To‘lov tasdiqlandi! +{scans} skan qo‘shildi.',
  scanPaymentFailed: 'Telegram Stars hisobini yaratib bo‘lmadi.',
  scanPaymentCancelled: 'To‘lov yakunlanmadi. Skanlar o‘zgarmadi.',
};

const EN_COPY: FoodUiCopy = {
  mainButton: 'FOOD SCANNER',
  scannerTitle: 'AI Food Scanner',
  scannerSubtitle: 'Live camera & instant meal breakdown',
  tabScanner: 'Scanner',
  tabHistory: 'History',
  tabHistoryTitle: 'MY FOOD HISTORY',
  freeScansLabel: 'Free daily scans',
  resetInLabel: 'Resets in',
  trialDaysLeftLabel: 'Trial: {days}d left',
  trialEndedLabel: '30-day free trial ended',
  purchasedScansLabel: 'Purchased scans',
  buyScansButton: 'Buy Scans ⭐',
  outOfScansBanner: 'No free or purchased scans left. Buy a scan pack — purchased scans never expire.',
  cameraButton: 'Open Camera',
  cameraHint: 'Rear phone camera',
  galleryButton: 'Choose from Gallery',
  galleryHint: 'Upload an existing photo',
  capturePhotoButton: 'Take Photo',
  cancelCameraButton: 'Back',
  cameraOpeningText: 'Starting rear camera...',
  cameraUnavailableFallback: 'Live camera stream is unavailable here. Tap below to launch your phone camera.',
  fallbackCameraButton: 'Phone Camera',
  previewTitle: 'Meal Preview',
  previewHint: 'Check the photo before AI analysis',
  retakeButton: 'Retake',
  pickAnotherButton: 'Another Photo',
  confirmAnalyzeButton: 'Analyze Dish',
  analyzingButton: 'Analyzing...',
  analyzingNote: 'Detecting dish, ingredients, portion weight & macros...',
  errorTitle: 'Could not recognize dish',
  errorNoDeductNote: 'No scan was deducted.',
  retryButton: 'Try Again',
  caloriesUnit: 'kcal',
  gramsUnit: 'g',
  proteinShort: 'Protein',
  fatShort: 'Fat',
  carbsShort: 'Carbs',
  ingredientsTitle: 'Ingredients',
  tipLabel: 'NOVA Tip',
  approximateNote: 'Approximate estimate without precision weighing.',
  newScanButton: 'Scan Another',
  todayLabel: 'Today',
  yesterdayLabel: 'Yesterday',
  mealsCountLabel: 'Meals',
  historyEmptyTitle: 'Your food diary is empty',
  historyEmptySubtitle: 'Snap a meal or pick a photo from gallery — all entries stay strictly on your phone.',
  deleteEntryLabel: 'Delete entry',
  clearHistoryButton: 'Clear All',
  confirmClearYes: 'Delete History',
  confirmClearNo: 'Cancel',
  modalCloseLabel: 'Close',
  scanModalTitle: 'Food Scan Packs',
  scanModalSubtitle: 'Official Telegram Stars checkout',
  scanModalBalanceLabel: 'Your scan balance',
  scanModalNoExpiryNote: 'Purchased scans never expire and never reset.',
  scanModalTelegramNote: 'Scans are credited only after Telegram payment verification.',
  scanPack50Title: '50 SCANS',
  scanPack50Desc: 'Never expires',
  scanPack50Cta: 'BUY FOR 50 ⭐',
  scanPack100Title: '100 SCANS',
  scanPack100Desc: 'Best value pack',
  scanPack100Cta: 'BUY FOR 100 ⭐',
  scanPopularBadge: 'POPULAR',
  scanPaymentWaiting: 'Waiting for Telegram payment confirmation...',
  scanPaymentVerifyBtn: 'Verify Payment',
  scanPaymentSuccess: 'Payment verified! +{scans} scans added.',
  scanPaymentFailed: 'Could not create Telegram Stars invoice. Please try again.',
  scanPaymentCancelled: 'Payment not completed. Scan balance unchanged.',
};

const TR_COPY: FoodUiCopy = {
  ...EN_COPY,
  mainButton: 'YEMEK TARAYICI',
  scannerTitle: 'AI Yemek Tarayıcı',
  scannerSubtitle: 'Gerçek kamera ve anlık kalori analizi',
  tabScanner: 'Tarayıcı',
  tabHistory: 'Geçmiş',
  tabHistoryTitle: 'BESLENME GEÇMİŞİM',
  freeScansLabel: 'Ücretsiz taramalar',
  resetInLabel: 'Sıfırlanma',
  trialDaysLeftLabel: 'Deneme: {days} gün',
  trialEndedLabel: '30 günlük deneme süresi doldu',
  purchasedScansLabel: 'Satın alınan taramalar',
  buyScansButton: 'Tarama Al ⭐',
  cameraButton: 'Kamerayı Aç',
  galleryButton: 'Galeriden Seç',
  capturePhotoButton: 'Fotoğraf Çek',
  cancelCameraButton: 'Geri',
  retakeButton: 'Yeniden Çek',
  confirmAnalyzeButton: 'Yemeği Analiz Et',
  analyzingButton: 'Analiz ediliyor...',
  errorNoDeductNote: 'Tarama hakkınız düşülmedi.',
  caloriesUnit: 'kcal',
  gramsUnit: 'g',
  proteinShort: 'Protein',
  fatShort: 'Yağ',
  carbsShort: 'Karb',
  ingredientsTitle: 'İçindekiler',
  scanModalTitle: 'Yemek Tarama Paketleri',
  scanPack50Title: '50 TARAMA',
  scanPack50Cta: '50 ⭐ İLE AL',
  scanPack100Title: '100 TARAMA',
  scanPack100Cta: '100 ⭐ İLE AL',
};

const ES_COPY: FoodUiCopy = {
  ...EN_COPY,
  mainButton: 'ESCÁNER DE COMIDA',
  scannerTitle: 'Escáner AI de Comida',
  scannerSubtitle: 'Cámara real y cálculo nutricional',
  tabScanner: 'Escáner',
  tabHistory: 'Historial',
  tabHistoryTitle: 'MI HISTORIAL DE COMIDAS',
  freeScansLabel: 'Escaneos gratis hoy',
  resetInLabel: 'Reinicio en',
  trialDaysLeftLabel: 'Prueba: {days} días',
  trialEndedLabel: 'La prueba de 30 días terminó',
  purchasedScansLabel: 'Escaneos comprados',
  buyScansButton: 'Comprar Escaneos ⭐',
  cameraButton: 'Abrir Cámara',
  galleryButton: 'Elegir de Galería',
  capturePhotoButton: 'Tomar Foto',
  cancelCameraButton: 'Volver',
  retakeButton: 'Repetir',
  confirmAnalyzeButton: 'Analizar Plato',
  analyzingButton: 'Analizando...',
  errorNoDeductNote: 'No se descontó ningún escaneo.',
  proteinShort: 'Proteína',
  fatShort: 'Grasa',
  carbsShort: 'Carbohid.',
  ingredientsTitle: 'Ingredientes',
  scanModalTitle: 'Paquetes de Escaneo',
  scanPack50Title: '50 ESCANEOS',
  scanPack50Cta: 'COMPRAR POR 50 ⭐',
  scanPack100Title: '100 ESCANEOS',
  scanPack100Cta: 'COMPRAR POR 100 ⭐',
};

const UK_COPY: FoodUiCopy = {
  ...RU_COPY,
  mainButton: 'СКАНЕР ЇЖІ',
  scannerTitle: 'AI Сканер їжі',
  scannerSubtitle: 'Справжня камера та фотоаналіз страв',
  tabHistory: 'Історія',
  tabHistoryTitle: 'ІСТОРІЯ МОГО ХАРЧУВАННЯ',
  freeScansLabel: 'Безкоштовні сканування',
  resetInLabel: 'Скидання через',
  trialDaysLeftLabel: 'Пробний період: {days} дн.',
  trialEndedLabel: '30-денний пробний період завершено',
  purchasedScansLabel: 'Куплені скани',
  buyScansButton: 'Купити скани ⭐',
  cameraButton: 'Відкрити камеру',
  galleryButton: 'Вибрати з галереї',
  capturePhotoButton: 'Зробити фото',
  confirmAnalyzeButton: 'Аналізувати страву',
  errorNoDeductNote: 'Ліміт сканувань не списано.',
  ingredientsTitle: 'Інгредієнти',
  scanModalTitle: 'Пакети сканувань їжі',
  scanPack50Title: '50 СКАНУВАНЬ',
  scanPack50Cta: 'КУПИТИ ЗА 50 ⭐',
  scanPack100Title: '100 СКАНУВАНЬ',
  scanPack100Cta: 'КУПИТИ ЗА 100 ⭐',
};

const KK_COPY: FoodUiCopy = {
  ...RU_COPY,
  mainButton: 'ТАҒАМ СКАНЕРІ',
  scannerTitle: 'AI Тағам Сканері',
  tabScanner: 'Сканер',
  tabHistory: 'Тарих',
  tabHistoryTitle: 'ТАМАҚТАНУ ТАРИХЫМ',
  freeScansLabel: 'Тегін сканерлеу',
  resetInLabel: 'Жаңартылуы',
  trialDaysLeftLabel: 'Сынақ мерзімі: {days} күн',
  purchasedScansLabel: 'Сатып алынған скандар',
  buyScansButton: 'Скан сатып алу ⭐',
  cameraButton: 'Камераны ашу',
  galleryButton: 'Галереядан таңдау',
  capturePhotoButton: 'Суретке түсіру',
  confirmAnalyzeButton: 'Тағамды талдау',
  scanPack50Title: '50 СКАН',
  scanPack50Cta: '50 ⭐ САТЫП АЛУ',
  scanPack100Title: '100 СКАН',
  scanPack100Cta: '100 ⭐ САТЫП АЛУ',
};

const TG_COPY: FoodUiCopy = {
  ...RU_COPY,
  mainButton: 'СКАНЕРИ ХӮРОК',
  scannerTitle: 'AI Сканери хӯрок',
  tabHistory: 'Таърих',
  tabHistoryTitle: 'ТАЪРИХИ ҒИЗОИ МАН',
  freeScansLabel: 'Сканҳои ройгон',
  purchasedScansLabel: 'Сканҳои харидашуда',
  buyScansButton: 'Харидани скан ⭐',
  cameraButton: 'Кушодани камера',
  galleryButton: 'Интихоб аз галерея',
  capturePhotoButton: 'Акс гирифтан',
  confirmAnalyzeButton: 'Таҳлили хӯрок',
  scanPack50Title: '50 СКАН',
  scanPack50Cta: 'ХАРИД БО 50 ⭐',
  scanPack100Title: '100 СКАН',
  scanPack100Cta: 'ХАРИД БО 100 ⭐',
};

const KY_COPY: FoodUiCopy = {
  ...RU_COPY,
  mainButton: 'ТАМАК СКАНЕРИ',
  scannerTitle: 'AI Тамак Сканери',
  tabHistory: 'Тарых',
  tabHistoryTitle: 'ТАМАКТАНУУ ТАРЫХЫМ',
  freeScansLabel: 'Акысыз сканерлөө',
  purchasedScansLabel: 'Сатып алынган скандар',
  buyScansButton: 'Скан сатып алуу ⭐',
  cameraButton: 'Камераны ачуу',
  galleryButton: 'Галереядан тандоо',
  capturePhotoButton: 'Сүрөткө тартуу',
  confirmAnalyzeButton: 'Тамакты талдоо',
  scanPack50Title: '50 СКАН',
  scanPack50Cta: '50 ⭐ САТЫП АЛУУ',
  scanPack100Title: '100 СКАН',
  scanPack100Cta: '100 ⭐ САТЫП АЛУУ',
};

const DE_COPY: FoodUiCopy = {
  ...EN_COPY,
  mainButton: 'ESSENS-SCANNER',
  scannerTitle: 'AI Essens-Scanner',
  tabScanner: 'Scanner',
  tabHistory: 'Verlauf',
  tabHistoryTitle: 'MEIN ESSENSVERLAUF',
  freeScansLabel: 'Gratis-Scans heute',
  purchasedScansLabel: 'Gekaufte Scans',
  buyScansButton: 'Scans kaufen ⭐',
  cameraButton: 'Kamera öffnen',
  galleryButton: 'Aus Galerie wählen',
  capturePhotoButton: 'Foto aufnehmen',
  confirmAnalyzeButton: 'Gericht analysieren',
  scanPack50Title: '50 SCANS',
  scanPack50Cta: 'FÜR 50 ⭐ KAUFEN',
  scanPack100Title: '100 SCANS',
  scanPack100Cta: 'FÜR 100 ⭐ KAUFEN',
};

const FR_COPY: FoodUiCopy = {
  ...EN_COPY,
  mainButton: 'SCANNER ALIMENTS',
  scannerTitle: 'Scanner Aliments AI',
  tabScanner: 'Scanner',
  tabHistory: 'Historique',
  tabHistoryTitle: 'MON JOURNAL ALIMENTAIRE',
  freeScansLabel: 'Scans gratuits',
  purchasedScansLabel: 'Scans achetés',
  buyScansButton: 'Acheter des scans ⭐',
  cameraButton: 'Ouvrir la caméra',
  galleryButton: 'Choisir dans la galerie',
  capturePhotoButton: 'Prendre la photo',
  confirmAnalyzeButton: 'Analyser le plat',
  scanPack50Title: '50 SCANS',
  scanPack50Cta: 'ACHETER 50 ⭐',
  scanPack100Title: '100 SCANS',
  scanPack100Cta: 'ACHETER 100 ⭐',
};

const AR_COPY: FoodUiCopy = {
  ...EN_COPY,
  mainButton: 'ماسح الطعام',
  scannerTitle: 'ماسح الطعام بالذكاء الاصطناعي',
  tabScanner: 'الماسح',
  tabHistory: 'السجل',
  tabHistoryTitle: 'سجل وجباتي',
  freeScansLabel: 'الفحوصات المجانية',
  purchasedScansLabel: 'الفحوصات المشتراة',
  buyScansButton: 'شراء فحوصات ⭐',
  cameraButton: 'فتح الكاميرا',
  galleryButton: 'اختر من المعرض',
  capturePhotoButton: 'التقاط صورة',
  confirmAnalyzeButton: 'تحليل الوجبة',
  scanPack50Title: '50 فحصاً',
  scanPack50Cta: 'شراء مقابل 50 ⭐',
  scanPack100Title: '100 فحص',
  scanPack100Cta: 'شراء مقابل 100 ⭐',
};

const COPY_BY_BASE_LANG: Record<string, FoodUiCopy> = {
  ru: RU_COPY,
  uz: UZ_COPY,
  en: EN_COPY,
  tr: TR_COPY,
  es: ES_COPY,
  uk: UK_COPY,
  kk: KK_COPY,
  tg: TG_COPY,
  ky: KY_COPY,
  de: DE_COPY,
  fr: FR_COPY,
  ar: AR_COPY,
};

export function getFoodUiCopy(lang?: string | null): FoodUiCopy {
  const base = resolveBaseLanguage(lang);
  return COPY_BY_BASE_LANG[base] || RU_COPY;
}

export function formatCopyTemplate(template: string, vars: Record<string, string | number>): string {
  let out = template;
  for (const [key, val] of Object.entries(vars)) {
    out = out.replaceAll(`{${key}}`, String(val));
  }
  return out;
}
