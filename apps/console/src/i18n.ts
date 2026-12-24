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
  tab: 'Sections', 'tab.publish': 'Publish', 'tab.history': 'History', 'tab.access': 'Access',
  history: 'Version history', historyEmpty: 'No versions yet.', historyFailed: 'The history could not be loaded.', events: 'Recent activity', noEvents: 'No activity yet.',
  version: 'Version', current: 'Live now', restore: 'Restore', confirmRestore: 'Confirm: restore this version', restored: 'The earlier version is live again.',
  'revision.PUBLISHED': 'Published', 'revision.SUPERSEDED': 'Replaced by a newer version', 'revision.WITHDRAWN': 'Taken offline', 'revision.DRAFT': 'Draft', 'revision.IN_REVIEW': 'In review',
  'revision.APPROVED': 'Approved', 'revision.SCHEDULED': 'Scheduled', 'revision.REJECTED': 'Rejected', 'revision.DISCARDED': 'Discarded', 'revision.default': 'Version',
  restoredFrom: 'Restored from version', 'rollback.NO_ROLE': 'Only a publisher can restore an earlier version.', 'rollback.SUSPENDED': 'The site is suspended.', 'rollback.NOTHING_TO_RESTORE': 'There is no earlier version to restore.',
  'event.PUBLISHED': 'Published', 'event.UNPUBLISHED': 'Taken offline', 'event.ROLLED_BACK': 'Earlier version restored', 'event.ROLLBACK': 'Earlier version restored', 'event.DRAFT_OPENED': 'Draft opened',
  'event.DRAFT_SAVED': 'Draft saved', 'event.DRAFT_DISCARDED': 'Draft discarded', 'event.SUBMITTED': 'Sent for review', 'event.APPROVED': 'Approved', 'event.REJECTED': 'Rejected',
  'event.ACCESS_GRANTED': 'Access granted', 'event.ACCESS_REVOKED': 'Access removed', 'event.POLICY_CHANGED': 'Review policy changed', 'event.REGISTRY_PENDING': 'Address update waiting', 'event.default': 'Activity',
  access: 'Who can do what', accessFailed: 'Access could not be loaded.', noGrants: 'No one else has a role on this site.', ownersOnly: 'Only owners can see the list of members.', member: 'Member',
  policy: 'Review before publishing', 'policy.on': 'A second person must approve every change.', 'policy.off': 'One person can publish their own changes.', accessNote: 'To add or remove people, use the access settings in your Kiorly app.',
  'role.OWNER': 'Owner', 'role.AUTHOR': 'Author', 'role.REVIEWER': 'Reviewer', 'role.PUBLISHER': 'Publisher', 'role.BRANCH_MANAGER': 'Branch manager', 'role.BILLING': 'Billing', 'role.default': 'Role',
  'err.OPEN_DRAFT_EXISTS': 'A draft is open. Publish or discard it before restoring an earlier version.', 'err.NOT_ROLLBACKABLE': 'That version cannot be restored.', 'err.HASH_MISMATCH': 'That version changed. Reload and try again.',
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
  tab: 'الأقسام', 'tab.publish': 'النشر', 'tab.history': 'السجل', 'tab.access': 'الصلاحيات',
  history: 'سجل النسخ', historyEmpty: 'لا توجد نسخ بعد.', historyFailed: 'تعذّر تحميل السجل.', events: 'آخر النشاط', noEvents: 'لا يوجد نشاط بعد.',
  version: 'النسخة', current: 'المنشورة الآن', restore: 'استعادة', confirmRestore: 'تأكيد استعادة هذه النسخة', restored: 'تمت استعادة النسخة السابقة.',
  'revision.PUBLISHED': 'منشورة', 'revision.SUPERSEDED': 'استُبدلت بنسخة أحدث', 'revision.WITHDRAWN': 'أُوقف نشرها', 'revision.DRAFT': 'مسودة', 'revision.IN_REVIEW': 'قيد المراجعة',
  restoredFrom: 'استعادة من النسخة', 'rollback.NO_ROLE': 'الاستعادة متاحة لمسؤول النشر فقط.', 'rollback.NOTHING_TO_RESTORE': 'لا توجد نسخة سابقة للاستعادة.',
  'event.PUBLISHED': 'تم النشر', 'event.UNPUBLISHED': 'تم إيقاف النشر', 'event.ROLLED_BACK': 'تمت استعادة نسخة سابقة', 'event.ROLLBACK': 'تمت استعادة نسخة سابقة', 'event.DRAFT_SAVED': 'تم حفظ المسودة',
  access: 'من يستطيع فعل ماذا', accessFailed: 'تعذّر تحميل الصلاحيات.', noGrants: 'لا أحد آخر لديه دور على هذا الموقع.', ownersOnly: 'المالكون فقط يرون قائمة الأعضاء.', member: 'عضو',
  policy: 'المراجعة قبل النشر', 'policy.on': 'يجب أن يوافق شخص ثانٍ على كل تغيير.', 'policy.off': 'يمكن لشخص واحد نشر تغييراته.', accessNote: 'لإضافة أشخاص أو إزالتهم استخدم إعدادات الصلاحيات في تطبيق كيورلي.',
  'role.OWNER': 'مالك', 'role.AUTHOR': 'كاتب', 'role.REVIEWER': 'مراجع', 'role.PUBLISHER': 'مسؤول النشر', 'role.BRANCH_MANAGER': 'مدير فرع', 'role.BILLING': 'الفوترة',
  'err.OPEN_DRAFT_EXISTS': 'توجد مسودة مفتوحة. انشرها أو احذفها قبل استعادة نسخة سابقة.', 'err.NOT_ROLLBACKABLE': 'لا يمكن استعادة هذه النسخة.',
  'err.default': 'لم تنجح العملية. حاول مرة أخرى.', 'err.FORBIDDEN': 'ليست لديك صلاحية لهذا الإجراء.', 'err.NO_SESSION': 'انتهت الجلسة. افتح «موقعي» من التطبيق مرة أخرى.',
};
/** Words of the console. A missing translation falls back to English, never to a raw key. */
export function translator(lang: Lang): (key: string) => string {
  const table = lang === 'ar' ? ar : {};
  return (key) => (table as Record<string, string>)[key] ?? (en as Record<string, string>)[key] ?? (en as Record<string, string>)[key.replace(/\.[^.]*$/, '.default')] ?? key;
}
export const dirOf = (lang: Lang): 'rtl' | 'ltr' => (lang === 'ar' ? 'rtl' : 'ltr');
