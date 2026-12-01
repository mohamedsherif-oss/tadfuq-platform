// Every SMS the platform sends, in English and Arabic. Messages follow the user's language.
type L = 'en' | 'ar';
type Vars = Record<string, string | number>;

const T = {
  code: ['Tadfuq code: {code}. Valid for {min} minutes. Never share it; Tadfuq will never ask for it.',
    'رمز تدفق: {code}. صالح لمدة {min} دقائق. لا تشاركه مع أحد؛ تدفق لن يطلبه منك أبدًا.'],
  signCode: ['Signing code for {ref}: {code}. Valid 10 minutes. It signs the agreement shown on screen only.',
    'رمز التوقيع للعقد {ref}: {code}. صالح 10 دقائق ويوقّع فقط العقد المعروض على الشاشة.'],
  emailCode: ['Tadfuq email confirmation code: {code}', 'رمز تأكيد البريد الإلكتروني من تدفق: {code}'],
  applicationReceived: ['We received the application for {company}. We usually reply within one business day.',
    'استلمنا طلب {company}. نرد عادة خلال يوم عمل واحد.'],
  approved: ['Good news: {company} is approved. Credit limit EGP {limit}. Sign in to finance your invoices.',
    'تمت الموافقة على {company}. الحد الائتماني {limit} ج.م. سجّل الدخول لتمويل فواتيرك.'],
  declined: ['We can\'t approve the application for {company} right now. Sign in to see why.',
    'لا يمكننا الموافقة على طلب {company} حاليًا. سجّل الدخول لمعرفة السبب.'],
  testTransfer: ['A test transfer under EGP 1 is on its way to the account ending {last4}. Find code {ref} on your statement and enter the amount in Tadfuq.',
    'تحويل تجريبي أقل من 1 ج.م في الطريق إلى الحساب المنتهي بـ{last4}. ابحث عن الرمز {ref} في كشف حسابك وأدخل المبلغ في تدفق.'],
  payoutAccountChanged: ['The payout account of {company} was changed to the account ending {last4}. If you did not ask for this, call Tadfuq now.',
    'تم تغيير حساب الصرف لشركة {company} إلى الحساب المنتهي بـ{last4}. إذا لم تطلب ذلك اتصل بتدفق فورًا.'],
  signed: ['Agreement {ref} signed. Cash within 48 hours.', 'تم توقيع العقد {ref}. تصل النقدية خلال 48 ساعة.'],
  paidOut: ['EGP {amount} for {ref} was sent to your account. Repay EGP {repay} by {date}.',
    'تم تحويل {amount} ج.م للعقد {ref} إلى حسابك. السداد {repay} ج.م بحلول {date}.'],
  paidOutFactoring: ['EGP {amount} for {ref} was sent to your account. Your buyer pays the invoice at its due date.',
    'تم تحويل {amount} ج.م للعقد {ref} إلى حسابك. يسدد عميلك الفاتورة في تاريخ استحقاقها.'],
  cancelled: ['Advance {ref} was cancelled before payout. The invoices were released.', 'تم إلغاء العقد {ref} قبل الصرف وتحرير الفواتير.'],
  reminderBefore: ['Reminder: EGP {amount} for {ref} is due on {date}.', 'تذكير: مبلغ {amount} ج.م للعقد {ref} يستحق يوم {date}.'],
  overdue: ['{ref} is overdue. Amount due today: EGP {amount}. Please pay or call us.', 'العقد {ref} متأخر. المستحق اليوم: {amount} ج.م. برجاء السداد أو الاتصال بنا.'],
  repaid: ['Thank you. {ref} is fully repaid.', 'شكرًا لك. تم سداد العقد {ref} بالكامل.'],
  dilution: ['Invoice {invoice} was {reason}: repay EGP {amount} by {date} on {ref}.', 'الفاتورة {invoice} {reason}: برجاء سداد {amount} ج.م بحلول {date} على العقد {ref}.'],
  defaulted: ['{ref} is in default. New financing is paused and your other advances are now due. Call us.',
    'العقد {ref} متعثر. تم إيقاف التمويل الجديد وأصبحت باقي العقود مستحقة. برجاء الاتصال بنا.'],
  complaint: ['Complaint {ref} received. First reply by {first}, answer by {answer}.', 'تم استلام الشكوى {ref}. أول رد بحلول {first} والرد النهائي بحلول {answer}.'],
  complaintReply: ['Tadfuq replied to complaint {ref}. Sign in to read it.', 'ردّ تدفق على الشكوى {ref}. سجّل الدخول للاطلاع.'],
  advisory: ['Advisory request {ref} received. We will send a proposal.', 'تم استلام طلب الاستشارة {ref}. سنرسل لك عرضًا.'],
  passwordChanged: ['Your Tadfuq password was changed. If this wasn\'t you, call us now.', 'تم تغيير كلمة مرور تدفق. إذا لم تكن أنت، اتصل بنا فورًا.'],
  securityChanged: ['Your Tadfuq sign-in settings changed: {what}. If this wasn\'t you, call us now.', 'تم تغيير إعدادات الدخول: {what}. إذا لم تكن أنت، اتصل بنا فورًا.'],
} satisfies Record<string, [string, string]>;

export type SmsKey = keyof typeof T;

export function smsText(key: SmsKey, lang: L, vars: Vars = {}): string {
  return T[key][lang === 'ar' ? 1 : 0].replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? ''));
}
