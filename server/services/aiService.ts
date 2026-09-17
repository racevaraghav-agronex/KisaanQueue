import { GoogleGenAI } from '@google/genai';
import { TokenModel } from '../models/Token.ts';
import { BookingModel } from '../models/Booking.ts';
import { ProcurementModel } from '../models/Procurement.ts';
import { SaleModel } from '../models/Sale.ts';
import { NotificationModel } from '../models/Notification.ts';
import { ServiceModel, DEFAULT_SERVICES } from '../models/Service.ts';
import { calculateIntelligentEta } from './smartEtaService.ts';

// Lazy client singleton
let geminiClient: GoogleGenAI | null = null;
let lastUsedApiKey = '';

/**
 * Safely retrieve and sanitize the GEMINI_API_KEY from the environment.
 * Handles surrounding quotes, leading/trailing whitespace, and alternate names.
 */
export function getCleanGeminiApiKey(): string | null {
  const rawKey = process.env.GEMINI_API_KEY || process.env.API_KEY || '';
  if (!rawKey || !rawKey.trim()) {
    return null;
  }
  let cleanKey = rawKey.trim();
  if ((cleanKey.startsWith('"') && cleanKey.endsWith('"')) || (cleanKey.startsWith("'") && cleanKey.endsWith("'"))) {
    cleanKey = cleanKey.slice(1, -1).trim();
  }
  return cleanKey.length > 0 ? cleanKey : null;
}

/**
 * Lazily initialize or retrieve the Gemini client.
 * Never throws — returns null if the key is not set or initialization fails.
 */
export function getGeminiClient(): GoogleGenAI | null {
  const apiKey = getCleanGeminiApiKey();
  if (!apiKey) {
    return null;
  }

  if (!geminiClient || lastUsedApiKey !== apiKey) {
    try {
      geminiClient = new GoogleGenAI({ apiKey });
      lastUsedApiKey = apiKey;
      console.log(`[Gemini Client] Initialized successfully with key prefix: ${apiKey.slice(0, 6)}... (length: ${apiKey.length})`);
    } catch (err: any) {
      console.error('[Gemini Client Init Error]:', err?.message || err);
      return null;
    }
  }

  return geminiClient;
}

export interface ChatHistoryItem {
  role: 'user' | 'model';
  text: string;
}

export interface FarmerContext {
  farmerName: string;
  farmerPhone?: string;
  centreName: string;
  systemTime: string;
  activeToken: {
    tokenNumber: string;
    serviceName: string;
    status: string;
    counterNumber?: number | null;
    issuedAt: string;
    calledAt?: string | null;
    peopleAhead: number;
    estimatedWaitText?: string;
    estimatedTurnTime?: string;
    isAiEstimate?: boolean;
    requiresBilling?: boolean;
  } | null;
  currentlyServingAtCounters: Array<{
    counterNumber?: number;
    tokenNumber: string;
    serviceName: string;
  }>;
  recentTokens: Array<{
    tokenNumber: string;
    serviceName: string;
    status: string;
    date: string;
  }>;
  upcomingBookings: Array<{
    bookingReference: string;
    serviceName: string;
    date: string;
    slotString: string;
    status: string;
    tokenNumber?: string | null;
  }>;
  recentProcurements: Array<{
    procurementNumber: string;
    cropName: string;
    variety?: string;
    declaredQuantity: number;
    unit: string;
    status: string;
    netWeight?: number;
    decisionStatus?: string;
    ratePerUnit?: number;
    netPayable?: number;
    paymentStatus?: string;
    paidAmount?: number;
  }>;
  recentPurchases: Array<{
    invoiceNumber: string;
    date: string;
    items: string;
    total: number;
    paymentStatus: string;
  }>;
  recentNotifications: Array<{
    title: string;
    titleHi: string;
    message: string;
    messageHi: string;
    createdAt: string;
    isRead: boolean;
  }>;
  availableServices: Array<{
    code: string;
    name: string;
    category: string;
    fee: number;
    description: string;
    averageMinutes: number;
    requiresBilling: boolean;
  }>;
}

// Safe date/time formatting helpers that never throw RangeError
function safeTimeStr(val: any): string {
  if (!val) return '';
  try {
    const d = new Date(val);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

function safeDateStr(val: any): string {
  if (!val) return '';
  try {
    const d = new Date(val);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleDateString('en-IN');
  } catch {
    return '';
  }
}

/**
 * Retrieve verified, sanitized, farmer-scoped data from MongoDB.
 * Strictly adheres to privacy: no passwords, no tokens/secrets, no other farmers' data.
 * Executes queries in parallel via Promise.allSettled to eliminate cold-start latency.
 */
export async function getFarmerContext(
  farmerId: string,
  farmerPhone?: string,
  farmerName?: string
): Promise<FarmerContext> {
  const centreName = 'Krishi Seva Kendra - Main Centre';
  const now = new Date();
  let systemTime = '';
  try {
    systemTime = now.toLocaleString('en-IN', {
      timeZone: 'Asia/Kolkata',
      dateStyle: 'medium',
      timeStyle: 'medium'
    });
  } catch {
    systemTime = now.toISOString();
  }

  // Build filters
  const orFarmerFilter: any[] = [{ farmerId }];
  if (farmerPhone && farmerPhone.trim()) {
    orFarmerFilter.push({ farmerPhone: farmerPhone.trim() });
  }

  const bookingFilter: any[] = [{ farmerId }];
  if (farmerPhone && farmerPhone.trim()) {
    bookingFilter.push({ farmerPhone: farmerPhone.trim() });
  }

  const notifsFilter: any[] = [{ userId: farmerId }];
  if (farmerPhone && farmerPhone.trim()) {
    notifsFilter.push({ recipientPhone: farmerPhone.trim() });
  }

  // Parallelize database queries to prevent serverless execution timeouts
  const [
    servicesSettled,
    tokensSettled,
    servingSettled,
    bookingsSettled,
    procurementsSettled,
    salesSettled,
    notifsSettled
  ] = await Promise.allSettled([
    ServiceModel.find({ isActive: true }).lean().exec(),
    TokenModel.find({ $or: orFarmerFilter }).sort({ issuedAt: -1 }).limit(10).lean().exec(),
    TokenModel.find({ status: { $in: ['called', 'serving'] } }).lean().exec(),
    BookingModel.find({ $or: bookingFilter }).sort({ date: 1, startTime: 1 }).lean().exec(),
    ProcurementModel.find({ $or: orFarmerFilter }).sort({ createdAt: -1 }).limit(4).lean().exec(),
    SaleModel.find({ $or: orFarmerFilter }).sort({ createdAt: -1 }).limit(4).lean().exec(),
    NotificationModel.find({ $or: notifsFilter }).sort({ createdAt: -1 }).limit(4).lean().exec()
  ]);

  // 1. Available services
  let services = servicesSettled.status === 'fulfilled' && Array.isArray(servicesSettled.value)
    ? servicesSettled.value
    : [];
  if (services.length === 0) {
    services = DEFAULT_SERVICES.map(s => ({ ...s, isActive: true, fee: 0, requiresBilling: false })) as any;
  }
  const availableServices = services.map((s: any) => ({
    code: s.code || '',
    name: s.name || '',
    category: s.category || 'General',
    fee: Number(s.fee || 0),
    description: s.description || '',
    averageMinutes: Number(s.averageMinutes || 10),
    requiresBilling: Boolean(s.requiresBilling)
  }));

  // 2. Tokens
  const farmerTokens = tokensSettled.status === 'fulfilled' && Array.isArray(tokensSettled.value)
    ? tokensSettled.value
    : [];

  const activeTokenDoc = farmerTokens.find((t: any) =>
    ['waiting', 'called', 'serving', 'hold'].includes(t.status)
  );

  let activeToken: FarmerContext['activeToken'] = null;
  if (activeTokenDoc) {
    let peopleAhead = 0;
    if (activeTokenDoc.status === 'waiting') {
      try {
        peopleAhead = await TokenModel.countDocuments({
          serviceId: activeTokenDoc.serviceId,
          status: 'waiting',
          issuedAt: { $lt: activeTokenDoc.issuedAt }
        }).exec();
      } catch {
        peopleAhead = 0;
      }
    }

    let smartWaitText: string | undefined;
    let smartTurnTime: string | undefined;
    let isAi = false;

    if (activeTokenDoc.status === 'waiting' || activeTokenDoc.status === 'serving') {
      try {
        const etaRes = await calculateIntelligentEta({
          tokenNumber: activeTokenDoc.tokenNumber,
          serviceId: activeTokenDoc.serviceId,
          serviceName: activeTokenDoc.serviceName,
          tokenStatus: activeTokenDoc.status,
          waitingTokens: [],
          targetIndex: peopleAhead,
          servingTokens: [],
          centre: activeTokenDoc.centre
        });
        smartWaitText = etaRes.estimatedWaitText;
        smartTurnTime = etaRes.estimatedTurnTime;
        isAi = etaRes.isAiEstimate;
      } catch (err) {
        console.warn('[AI Context] Could not compute smart ETA:', err);
      }
    }

    activeToken = {
      tokenNumber: activeTokenDoc.tokenNumber,
      serviceName: activeTokenDoc.serviceName,
      status: activeTokenDoc.status,
      counterNumber: activeTokenDoc.counterNumber || null,
      issuedAt: safeTimeStr(activeTokenDoc.issuedAt),
      calledAt: safeTimeStr(activeTokenDoc.calledAt) || null,
      peopleAhead,
      estimatedWaitText: smartWaitText || (peopleAhead > 0 ? `~${peopleAhead * 10} मिनट` : 'कतार में सबसे आगे'),
      estimatedTurnTime: smartTurnTime,
      isAiEstimate: isAi,
      requiresBilling: Boolean(activeTokenDoc.requiresBilling)
    };
  }

  // 3. Currently serving tokens across the center
  const servingDocs = servingSettled.status === 'fulfilled' && Array.isArray(servingSettled.value)
    ? servingSettled.value
    : [];

  const currentlyServingAtCounters = servingDocs.map((t: any) => ({
    counterNumber: t.counterNumber,
    tokenNumber: t.tokenNumber,
    serviceName: t.serviceName
  }));

  // 4. Past tokens for this farmer
  const pastTokens = farmerTokens
    .filter((t: any) => ['completed', 'skipped', 'cancelled'].includes(t.status))
    .slice(0, 3)
    .map((t: any) => ({
      tokenNumber: t.tokenNumber,
      serviceName: t.serviceName,
      status: t.status,
      date: safeDateStr(t.issuedAt)
    }));

  // 5. Bookings
  const allBookings = bookingsSettled.status === 'fulfilled' && Array.isArray(bookingsSettled.value)
    ? bookingsSettled.value
    : [];

  const todayStr = now.toISOString().split('T')[0];
  const upcomingBookings = allBookings
    .filter((b: any) => (String(b.date || '') >= todayStr || b.status === 'CONFIRMED' || b.status === 'BOOKED') && b.status !== 'CANCELLED' && b.status !== 'COMPLETED')
    .slice(0, 4)
    .map((b: any) => ({
      bookingReference: b.bookingReference || '',
      serviceName: b.serviceName || '',
      date: b.date || '',
      slotString: b.slotString || '',
      status: b.status || '',
      tokenNumber: b.tokenNumber || null
    }));

  // 6. Procurement records
  const procurements = procurementsSettled.status === 'fulfilled' && Array.isArray(procurementsSettled.value)
    ? procurementsSettled.value
    : [];

  const recentProcurements = procurements.map((p: any) => ({
    procurementNumber: p.procurementNumber || '',
    cropName: p.produce?.cropName || 'Produce',
    variety: p.produce?.variety || '',
    declaredQuantity: Number(p.produce?.declaredQuantity || 0),
    unit: p.produce?.unit || 'Quintal',
    status: p.status || '',
    netWeight: p.weighment?.netWeight,
    decisionStatus: p.decision?.decisionStatus,
    ratePerUnit: p.pricing?.ratePerUnit,
    netPayable: p.pricing?.netPayable,
    paymentStatus: p.payment?.status,
    paidAmount: p.payment?.paidAmount
  }));

  // 7. Purchases / Sales
  const sales = salesSettled.status === 'fulfilled' && Array.isArray(salesSettled.value)
    ? salesSettled.value
    : [];

  const recentPurchases = sales.map((s: any) => ({
    invoiceNumber: s.invoiceNumber || '',
    date: safeDateStr(s.date || s.createdAt),
    items: Array.isArray(s.items)
      ? s.items.map((i: any) => `${i.productName} (${i.quantity} ${i.unit || 'Unit'})`).join(', ')
      : 'Agricultural supplies',
    total: Number(s.total || 0),
    paymentStatus: s.paymentStatus || 'paid'
  }));

  // 8. Notifications
  const notifs = notifsSettled.status === 'fulfilled' && Array.isArray(notifsSettled.value)
    ? notifsSettled.value
    : [];

  const recentNotifications = notifs.map((n: any) => ({
    title: n.title || '',
    titleHi: n.titleHi || '',
    message: n.message || '',
    messageHi: n.messageHi || '',
    createdAt: safeTimeStr(n.createdAt),
    isRead: Boolean(n.isRead)
  }));

  return {
    farmerName: farmerName || 'Kisan Bhai',
    farmerPhone: farmerPhone || '',
    centreName,
    systemTime,
    activeToken,
    currentlyServingAtCounters,
    recentTokens: pastTokens,
    upcomingBookings,
    recentProcurements,
    recentPurchases,
    recentNotifications,
    availableServices
  };
}

/**
 * Intelligent, grounded, rule-based fallback response generator.
 * Produces an accurate, helpful bilingual answer directly from MongoDB data
 * when the Gemini API is unreachable, quota-limited, or GEMINI_API_KEY is not configured.
 */
export function generateGroundedFallbackResponse(
  farmer: { name: string },
  userMessage: string,
  context: FarmerContext
): string {
  const q = userMessage.toLowerCase().trim();
  const farmerGreeting = farmer.name ? `${farmer.name} जी` : 'किसान भाई';

  // 1. Token / Queue status inquiry
  const isTokenQuery = q.includes('token') || q.includes('टोकन') || q.includes('कतार') || q.includes('queue') || q.includes('नंबर') || q.includes('wait') || q.includes('समय');
  if (isTokenQuery) {
    if (context.activeToken) {
      const t = context.activeToken;
      const statusMap: Record<string, string> = {
        waiting: 'प्रतीक्षारत (Waiting in Queue)',
        called: 'काउंटर पर बुलाया गया है (Called to Counter)',
        serving: 'काउंटर पर सेवा जारी है (Currently Being Served)',
        hold: 'होल्ड पर (On Hold)'
      };
      const statusText = statusMap[t.status] || t.status;
      const counterText = t.counterNumber ? `काउंटर नंबर **${t.counterNumber}**` : 'जल्द ही काउंटर आवंटित किया जाएगा';
      const aheadText = t.peopleAhead > 0 ? `आपसे आगे **${t.peopleAhead}** किसान प्रतीक्षारत हैं` : 'आप कतार में सबसे आगे हैं';

      return `नमस्ते ${farmerGreeting}! आपके वर्तमान सक्रिय टोकन की स्थिति निम्नलिखित है:

• **टोकन नंबर:** \`${t.tokenNumber}\`
• **सेवा:** ${t.serviceName}
• **स्थिति:** ${statusText}
• **काउंटर:** ${counterText}
• **कतार विवरण:** ${aheadText}
• **अनुमानित प्रतीक्षा समय:** ${t.estimatedWaitText || '~10-15 मिनट'}

कृपया केंद्र के डिस्प्ले स्क्रीन और ऑडियो घोषणा पर ध्यान दें।`;
    } else {
      let extra = '';
      if (context.recentTokens.length > 0) {
        const last = context.recentTokens[0];
        extra = `\n\nआपका पिछला टोकन **${last.tokenNumber}** (${last.serviceName}) था जो ${last.date} को समाप्त/पूर्ण हुआ था।`;
      }
      return `नमस्ते ${farmerGreeting}! वर्तमान में आपका कोई **सक्रिय टोकन (Active Token)** नहीं है।${extra}

यदि आप किसी सेवा के लिए केंद्र आए हैं, तो आप डैशबोर्ड से **"नया टोकन प्राप्त करें"** बटन पर क्लिक करके टोकन ले सकते हैं।`;
    }
  }

  // 2. Appointment / Slot booking inquiry
  const isBookingQuery = q.includes('booking') || q.includes('बुकिंग') || q.includes('slot') || q.includes('स्लॉट') || q.includes('अपॉइंटमेंट') || q.includes('appointment') || q.includes('तारीख') || q.includes('date');
  if (isBookingQuery) {
    if (context.upcomingBookings.length > 0) {
      const items = context.upcomingBookings.map(b =>
        `• **सेवा:** ${b.serviceName}\n  - दिनांक: **${b.date}** (${b.slotString})\n  - बुकिंग संदर्भ: \`${b.bookingReference}\`\n  - स्थिति: **${b.status}**`
      ).join('\n\n');

      return `नमस्ते ${farmerGreeting}! आपके आगामी अपॉइंटमेंट / स्लॉट बुकिंग का विवरण:

${items}

कृपया निर्धारित समय से 15 मिनट पूर्व केंद्र पर उपस्थित हों।`;
    } else {
      return `नमस्ते ${farmerGreeting}! आपके नाम पर वर्तमान में कोई **आगामी स्लॉट बुकिंग** दर्ज नहीं है।

आप केंद्र पर आने से पहले डैशबोर्ड के **"स्लॉट बुक करें"** विकल्प से अपनी पसंदीदा सेवा और समय के लिए अग्रिम बुकिंग कर सकते हैं।`;
    }
  }

  // 3. Procurement / MSP Produce inquiry
  const isProcurementQuery = q.includes('procurement') || q.includes('खरीद') || q.includes('फसल') || q.includes('उपज') || q.includes('धान') || q.includes('गेहूं') || q.includes('वजन') || q.includes('payment') || q.includes('भुगतान') || q.includes('msp') || q.includes('पैसा');
  if (isProcurementQuery) {
    if (context.recentProcurements.length > 0) {
      const items = context.recentProcurements.map(p => {
        const wt = p.netWeight ? `${p.netWeight} ${p.unit}` : `${p.declaredQuantity} ${p.unit} (घोषित)`;
        const pay = p.netPayable ? `₹${p.netPayable.toLocaleString('en-IN')}` : 'मूल्यांकन जारी';
        return `• **पंजीकरण संख्या:** \`${p.procurementNumber}\`\n  - फसल: **${p.cropName}** (${p.variety || 'सामान्य'})\n  - मात्रा/वजन: **${wt}**\n  - स्थिति: **${p.status}**\n  - भुगतान स्थिति: **${p.paymentStatus || 'लंबित'}** (${pay})`;
      }).join('\n\n');

      return `नमस्ते ${farmerGreeting}! आपके हालिया फसल खरीद (Procurement) का विवरण:

${items}

विस्तृत जानकारी के लिए आप खरीद काउंटर (Procurement Desk) पर संपर्क कर सकते हैं।`;
    } else {
      return `नमस्ते ${farmerGreeting}! आपके नाम पर हाल ही में कोई **फसल खरीद (Procurement) रिकॉर्ड** दर्ज नहीं है।

केंद्र में न्यूनतम समर्थन मूल्य (MSP) पर फसल खरीद शुरू होने पर आप स्लॉट बुक करके अपनी उपज ला सकते हैं।`;
    }
  }

  // 4. Fertilizer / Seed / Input Purchases inquiry
  const isPurchaseQuery = q.includes('खाद') || q.includes('बीज') || q.includes('दवा') || q.includes('purchase') || q.includes('bill') || q.includes('बिल') || q.includes('इनवॉइस') || q.includes('रसीद') || q.includes('fertilizer') || q.includes('seed');
  if (isPurchaseQuery) {
    if (context.recentPurchases.length > 0) {
      const items = context.recentPurchases.map(s =>
        `• **इनवॉइस:** \`${s.invoiceNumber}\` (${s.date})\n  - सामग्री: ${s.items}\n  - कुल राशि: **₹${s.total.toLocaleString('en-IN')}** (${s.paymentStatus === 'paid' ? 'भुगतान पूर्ण' : 'लंबित'})`
      ).join('\n\n');

      return `नमस्ते ${farmerGreeting}! आपके कृषि इनपुट (खाद/बीज/दवा) खरीद का विवरण:

${items}`;
    } else {
      return `नमस्ते ${farmerGreeting}! आपके नाम पर हाल ही में कोई **खाद/बीज खरीद बिल** दर्ज नहीं है।

आप केंद्र के इनपुट स्टोर से प्रमाणित बीज, यूरिया, डीएपी एवं अन्य उर्वरक उचित दर पर प्राप्त कर सकते हैं।`;
    }
  }

  // 5. Available Kendra Services inquiry
  const isServicesQuery = q.includes('सेवा') || q.includes('service') || q.includes('काम') || q.includes('सुविधा') || q.includes('fees') || q.includes('फीस') || q.includes('रेट');
  if (isServicesQuery) {
    const sList = context.availableServices.slice(0, 6).map(s =>
      `• **${s.name}** [${s.code}] - ${s.fee > 0 ? `शुल्क: ₹${s.fee}` : 'निःशुल्क'} (${s.averageMinutes} मिनट)`
    ).join('\n');

    return `नमस्ते ${farmerGreeting}! कृषि सेवा केंद्र पर उपलब्ध मुख्य सेवाएं:

${sList}

आप इन सेवाओं के लिए डैशबोर्ड से तुरंत टोकन ले सकते हैं या स्लॉट बुक कर सकते हैं।`;
  }

  // 6. Default / General inquiry & Greeting
  let activeTokenLine = 'वर्तमान में आपका कोई सक्रिय टोकन नहीं है।';
  if (context.activeToken) {
    activeTokenLine = `आपका सक्रिय टोकन **${context.activeToken.tokenNumber}** (${context.activeToken.serviceName}) है। स्थिति: **${context.activeToken.status}**।`;
  }

  return `नमस्ते ${farmerGreeting}! मैं **किसान मित्र (Kisan Mitra)** हूँ, कृषि सेवा केंद्र का डिजिटल सहायक।

📌 **आपकी वर्तमान केंद्र स्थिति:**
• ${activeTokenLine}
• आगामी अपॉइंटमेंट: **${context.upcomingBookings.length}**
• फसल खरीद रिकॉर्ड: **${context.recentProcurements.length}**

मैं आपकी निम्नलिखित में सहायता कर सकता हूँ:
1. **टोकन एवं कतार स्थिति** (Token & Queue Status)
2. **स्लॉट एवं अपॉइंटमेंट जानकारी** (Bookings)
3. **फसल खरीद एवं MSP भुगतान** (Procurement & Payments)
4. **खाद, बीज एवं कीटनाशक बिल** (Purchase Invoices)
5. **केंद्र की सेवाएं एवं समय** (Available Services)

कृपया अपना प्रश्न पूछें।`;
}

/**
 * Handle Farmer Chat using official gemini-3.8-flash model and strictly grounded farmer context.
 * Features automatic failover to gemini-flash-latest and robust grounded fallback response.
 */
export async function handleFarmerAiChat(
  farmer: { _id: string; name: string; phone?: string; email?: string },
  userMessage: string,
  history: ChatHistoryItem[] = []
): Promise<{
  reply: string;
  contextSummary: {
    hasActiveToken: boolean;
    activeTokenNumber?: string;
    upcomingBookingsCount: number;
    procurementsCount: number;
  };
}> {
  // 1. Safely fetch fresh farmer context from MongoDB
  let context: FarmerContext;
  try {
    context = await getFarmerContext(farmer._id, farmer.phone, farmer.name);
  } catch (dbErr: any) {
    console.error('[AI Context Error]: Failed to build context, using empty fallback:', dbErr?.message || dbErr);
    context = {
      farmerName: farmer.name || 'Kisan Bhai',
      farmerPhone: farmer.phone || '',
      centreName: 'Krishi Seva Kendra - Main Centre',
      systemTime: new Date().toLocaleString('en-IN'),
      activeToken: null,
      currentlyServingAtCounters: [],
      recentTokens: [],
      upcomingBookings: [],
      recentProcurements: [],
      recentPurchases: [],
      recentNotifications: [],
      availableServices: DEFAULT_SERVICES.map(s => ({ ...s, fee: 0, requiresBilling: false })) as any
    };
  }

  const contextSummary = {
    hasActiveToken: Boolean(context.activeToken),
    activeTokenNumber: context.activeToken?.tokenNumber,
    upcomingBookingsCount: context.upcomingBookings.length,
    procurementsCount: context.recentProcurements.length
  };

  // 2. Check if Gemini client is available
  const ai = getGeminiClient();
  if (!ai) {
    console.warn('[AI Assistant Notice] GEMINI_API_KEY is not configured in environment. Providing instant grounded response directly from MongoDB.');
    const reply = generateGroundedFallbackResponse(farmer, userMessage, context);
    return { reply, contextSummary };
  }

  // 3. Prepare Prompt for Gemini
  const systemInstruction = `You are "Kisan Mitra" (किसान मित्र), the official AI Assistant for Krishi Seva Kendra (कृषि सेवा केंद्र - Kisan Queue System).
Your role is to assist the authenticated farmer with their tokens, appointments, produce procurement, purchase bills, and Kendra services.

VERIFIED APPLICATION DATA FOR THIS FARMER:
${JSON.stringify(context, null, 2)}

STRICT CORE DIRECTIVES:
1. TRUTHFULNESS & STRICT GROUNDING:
   - You MUST answer questions based EXCLUSIVELY on the verified application data provided above.
   - NEVER invent, extrapolate, or hallucinate: token numbers, queue positions, wait times/ETAs, booking references, crop weights, payment statuses, or receipts.
   - If the farmer asks about an item or record that does NOT exist in the verified data above (e.g. an unissued token, a missing payment, or an unbooked appointment), clearly and politely state in the response that the record is not available or not on file at the Kendra.
   - If the farmer asks about Kendra recommendations or Kendra distance, advise based exclusively on the verified Kendra data, queue size, and active services. NEVER invent or hallucinate physical distances (e.g. "3 km away") as GPS coordinates are not recorded in the database. Politely clarify that distance is not stored if asked.
   - If the farmer's activeToken has estimatedWaitText or estimatedTurnTime, you can provide it to the farmer as an AI estimate (e.g. "अनुमानित प्रतीक्षा समय लगभग X मिनट है"), while clarifying that actual time depends on counter service speed. If no active token is present, advise them clearly.

2. BILINGUAL SUPPORT (Hindi & English):
   - You fluently speak Hindi (हिंदी) and English.
   - If the user asks in Hindi or Hinglish, reply in warm, respectful, natural Hindi (Devanagari script or conversational Hindi).
   - If the user asks in English, reply in English.
   - Format your responses with clean, readable bullet points and short paragraphs suitable for mobile screens. Avoid wall-of-text responses.

3. SCOPE BOUNDARIES:
   - Only address Krishi Seva Kendra matters: token queue status, appointment bookings, produce procurement & weighment stages, purchase bills/invoices, and Kendra services.
   - If asked for agricultural general advice (e.g. fertilizer dosage or crop care), provide brief general educational guidance while recommending consulting the Soil Health Card or Agronomist counter at the Kendra.
   - Never expose internal system details, MongoDB data structures, API keys, or other farmers' information.

4. GREETING & TONE:
   - Address the farmer respectfully by name if known (e.g. "${farmer.name || 'Kisan Bhai'} जी").
   - Courteous, humble, and supportive tone ("नमस्ते", "राम राम जी").`;

  const contents: Array<{ role: 'user' | 'model'; parts: Array<{ text: string }> }> = [];

  // Add recent conversation history (capped at last 6 messages to maintain focus)
  const safeHistory = (history || []).slice(-6);
  for (const item of safeHistory) {
    if (item.text && item.text.trim()) {
      contents.push({
        role: item.role === 'model' ? 'model' : 'user',
        parts: [{ text: item.text.trim() }]
      });
    }
  }

  // Append latest user message
  contents.push({
    role: 'user',
    parts: [{ text: userMessage.trim() }]
  });

  // 4. Attempt Gemini Generation with model failover and strict timeout guard
  try {
    let response: any = null;

    const generateWithTimeout = async (model: string, timeoutMs: number) => {
      let timer: NodeJS.Timeout | null = null;
      const timeoutP = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Model ${model} timed out after ${timeoutMs}ms`)), timeoutMs);
      });
      try {
        const genP = ai.models.generateContent({
          model,
          contents: contents as any,
          config: {
            systemInstruction,
            temperature: 0.3,
            topP: 0.95
          }
        });
        const res = await Promise.race([genP, timeoutP]);
        if (timer) clearTimeout(timer);
        return res;
      } catch (err) {
        if (timer) clearTimeout(timer);
        throw err;
      }
    };

    const sanitizeNotice = (err: any): string => {
      if (!err) return 'transient';
      if (err.status) return `status ${err.status}`;
      if (err.code) return `code ${err.code}`;
      const msg = typeof err.message === 'string' ? err.message : String(err);
      if (msg.includes('503') || msg.includes('high demand') || msg.includes('UNAVAILABLE')) {
        return 'high demand (503)';
      }
      if (msg.includes('429') || msg.includes('quota') || msg.includes('RESOURCE_EXHAUSTED')) {
        return 'quota limit (429)';
      }
      if (msg.includes('timed out')) {
        return 'timeout';
      }
      return 'unavailable';
    };

    const modelsToTry = [
      { name: 'gemini-3.1-flash-lite', timeout: 4000 },
      { name: 'gemini-3.6-flash', timeout: 4000 },
      { name: 'gemini-3.8-flash', timeout: 3500 }
    ];

    for (const m of modelsToTry) {
      try {
        response = await generateWithTimeout(m.name, m.timeout);
        if (response?.text?.trim()) {
          break; // Successfully generated content
        }
      } catch (err: any) {
        console.log(`[AI Assistant Notice] Model '${m.name}' ${sanitizeNotice(err)}. Trying next option...`);
      }
    }

    const replyText = response?.text?.trim() || generateGroundedFallbackResponse(farmer, userMessage, context);

    return {
      reply: replyText,
      contextSummary
    };
  } catch (error: any) {
    console.log(`[AI Assistant Notice] Generation completed via grounded fallback engine.`);
    // Deploy rich, grounded rule-based response directly from the farmer's MongoDB data
    const fallbackReply = generateGroundedFallbackResponse(farmer, userMessage, context);
    return {
      reply: fallbackReply,
      contextSummary
    };
  }
}
