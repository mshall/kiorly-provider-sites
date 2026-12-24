export type Lang = 'ar' | 'en' | 'fr' | 'es';
const en = {
  title: 'My website', loading: 'Loading…', notConfigured: 'This console is not configured yet.', needSession: 'Open My website from your Kiorly app to continue.',
  unavailable: 'My website is temporarily unavailable. The rest of your app keeps working. Try again in a few minutes.', retry: 'Try again',
  noSites: 'You have no website yet.', status: 'Status', address: 'Address', none: 'Not available yet',
  'state.LIVE': 'Live', 'state.NOT_PUBLISHED': 'Not published', 'state.SUSPENDED': 'Suspended', 'state.UNPUBLISHED': 'Taken offline', 'state.WITHDRAWN': 'Withdrawn',
  publish: 'Publish', unpublish: 'Take offline', confirmUnpublish: 'Confirm: take the site offline', cancel: 'Cancel', published: 'Published.', unpublished: 'The site is offline.',
  domains: 'Domains', noDomains: 'No domains yet.', primary: 'Primary', attention: 'Needs attention',
  'domain.REQUESTED': 'Requested', 'domain.PENDING_PROOF': 'Waiting for the ownership record', 'domain.PENDING_ROUTING': 'Waiting for the address record', 'domain.TLS_PENDING': 'Securing the connection',
  'domain.READY': 'Ready', 'domain.ACTIVE': 'Active', 'domain.DEGRADED': 'Problem detected', 'domain.SUSPENDED': 'Suspended', 'domain.DETACHED': 'Detached', 'domain.QUARANTINED': 'On hold',
  'why.NO_ROLE': 'Only a publisher can publish.', 'why.NO_DRAFT': 'There is nothing new to publish.', 'why.NOT_READY': 'Fix the items below first.', 'why.NEEDS_REVIEW': 'Waiting for a reviewer.',
  'why.SUSPENDED': 'The site is suspended.', 'why.STALE_BASE': 'The draft is out of date. Open it again in the editor.',
  'blocker.default': 'Something needs fixing before you can publish.',
  'err.default': 'That did not work. Try again.', 'err.UNAVAILABLE': 'The service is not answering. Try again in a few minutes.', 'err.NETWORK': 'The service is not answering. Try again in a few minutes.',
  'err.FORBIDDEN': 'You do not have permission to do that.', 'err.PERMISSION_REVOKED': 'Your permission changed. Reload and try again.', 'err.PUBLISH_BLOCKED': 'The site is not ready to publish.',
  'err.REGISTRY_PENDING': 'The address is still being set up. Try again shortly.', 'err.VERSION_CONFLICT': 'The draft changed. Reload and try again.', 'err.NEEDS_REVIEW': 'A reviewer must approve first.',
  'err.SITE_SUSPENDED': 'The site is suspended.', 'err.NO_SESSION': 'Your session ended. Open My website from your Kiorly app again.', 'err.FEATURE_DISABLED': 'My website is not turned on yet.',
} as const;
type Key = keyof typeof en;
const ar: Partial<Record<Key, string>> = {
  title: 'موقعي', loading: 'جارٍ التحميل…', notConfigured: 'لم يتم إعداد هذه الصفحة بعد.', needSession: 'افتح «موقعي» من تطبيق كيورلي للمتابعة.',
  unavailable: 'خدمة «موقعي» غير متاحة مؤقتًا. باقي التطبيق يعمل. حاول بعد دقائق.', retry: 'حاول مرة أخرى', noSites: 'ليس لديك موقع بعد.', status: 'الحالة', address: 'العنوان', none: 'غير متاح بعد',
  'state.LIVE': 'منشور', 'state.NOT_PUBLISHED': 'غير منشور', 'state.SUSPENDED': 'موقوف', 'state.UNPUBLISHED': 'تم إيقاف النشر', 'state.WITHDRAWN': 'تم السحب',
  publish: 'نشر', unpublish: 'إيقاف النشر', confirmUnpublish: 'تأكيد إيقاف نشر الموقع', cancel: 'إلغاء', published: 'تم النشر.', unpublished: 'الموقع غير منشور الآن.',
  domains: 'النطاقات', noDomains: 'لا توجد نطاقات بعد.', primary: 'الأساسي', attention: 'يحتاج انتباهك',
  'domain.ACTIVE': 'يعمل', 'domain.READY': 'جاهز', 'domain.DEGRADED': 'تم رصد مشكلة', 'domain.DETACHED': 'مفصول', 'domain.SUSPENDED': 'موقوف',
  'why.NO_ROLE': 'النشر متاح لمسؤول النشر فقط.', 'why.NO_DRAFT': 'لا توجد تغييرات للنشر.', 'why.NOT_READY': 'أصلح البنود أدناه أولًا.',
  'err.default': 'لم تنجح العملية. حاول مرة أخرى.', 'err.FORBIDDEN': 'ليست لديك صلاحية لهذا الإجراء.', 'err.NO_SESSION': 'انتهت الجلسة. افتح «موقعي» من التطبيق مرة أخرى.',
};
/** Words of the console. A missing translation falls back to English, never to a raw key. */
export function translator(lang: Lang): (key: string) => string {
  const table = lang === 'ar' ? ar : {};
  return (key) => (table as Record<string, string>)[key] ?? (en as Record<string, string>)[key] ?? (en as Record<string, string>)[key.replace(/\.[^.]*$/, '.default')] ?? key;
}
export const dirOf = (lang: Lang): 'rtl' | 'ltr' => (lang === 'ar' ? 'rtl' : 'ltr');
