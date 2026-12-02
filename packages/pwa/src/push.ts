/**
 * Web Push: subscription lifecycle, VAPID config, typed payloads, and a per-locale body.
 *
 * The locale is stored ON the subscription, not read from the sending request: a push is
 * composed on a server with no request context, and a notification in the wrong language
 * is a real bug that users report as "the app is broken".
 */

import type { Clock } from '@ultimat3/core';
import { systemClock } from '@ultimat3/core';

export interface VapidConfig {
  readonly publicKey: string;
  /** `mailto:` or an https URL — required by the spec, checked by every push service. */
  readonly subject: string;
}

export interface PushSubscriptionKeys {
  readonly p256dh: string;
  readonly auth: string;
}

export interface PushSubscriptionRecord {
  readonly endpoint: string;
  readonly keys: PushSubscriptionKeys;
  /** BCP-47, captured at subscribe time. */
  readonly locale: string;
  readonly timeZone: string;
  /**
   * Whose device this is — never `null`: a push is for a person, `pushSubscribe` stores
   * `ctx.actor.id`, and `x_push_subscriptions.actor_id` is `not null`. Both stores refuse a missing
   * one with `X_PWA_PUSH_SUBSCRIPTION_INVALID` (`assertSubscriber`).
   */
  readonly actorId: string;
  /**
   * The sign-in session that subscribed — `ctx.actor.sessionId`, which `@ultimat3/auth` sets for a
   * cookie sign-in. The device ends with it: signing that session out, revoking it, or disabling
   * the account removes the row (`onSessionEvent`). Absent for an actor with no session (an api
   * key's user, a test's `userActor`) and on a row stored before the column: such a row belongs to
   * no sign-in, so it goes on its holder's next sign-out of ANY session.
   */
  readonly sessionId?: string | undefined;
  readonly createdAt: number;
  readonly expirationTime: number | null;
}

export type SubscriptionState = 'active' | 'expired' | 'gone';

/**
 * A 404/410 from the push service means the subscription is dead — delete it, don't retry.
 *
 * `clock`, never `Date.now()`: this package's boundary says `Determinism | no Date.now()` without
 * qualification, and an injectable default is still a wall-clock read living in the module. Every
 * other "now" in the framework goes through a `Clock`, so a caller freezing time freezes this too
 * rather than having to know that one function takes epoch milliseconds instead.
 */
export function subscriptionState(
  record: PushSubscriptionRecord,
  lastStatus: number | null,
  clock: Clock = systemClock,
): SubscriptionState {
  if (lastStatus === 404 || lastStatus === 410) return 'gone';
  const now = clock.now().getTime();
  if (record.expirationTime !== null && record.expirationTime <= now) return 'expired';
  return 'active';
}

/** Translation function from `@ultimat3/i18n`, bound to the subscriber's locale. */
export type Translate = (key: string, params?: Readonly<Record<string, string | number>>) => string;

export interface PushPayload {
  /** i18n catalog keys, never literal strings. */
  readonly titleKey: string;
  readonly bodyKey: string;
  readonly params?: Readonly<Record<string, string | number>>;
  /** Deep link opened by `notificationclick`. */
  readonly url: string;
  /** Collapse key: a newer notification with the same tag replaces the older one. */
  readonly tag?: string;
  readonly icon?: string;
  readonly badge?: string;
  /** Alert again when the `tag` above is replaced. Ignored, with a warning, without one. */
  readonly renotify?: boolean;
  readonly requireInteraction?: boolean;
  /** Buttons; a button's `url` is what tapping IT opens (this origin only), else `url` above. */
  readonly actions?: readonly {
    readonly action: string;
    readonly titleKey: string;
    readonly url?: string;
  }[];
}

export interface RenderedNotification {
  readonly title: string;
  readonly body: string;
  readonly url: string;
  readonly tag: string | null;
  readonly icon: string | null;
  readonly badge: string | null;
  readonly renotify: boolean;
  readonly requireInteraction: boolean;
  readonly actions: readonly {
    readonly action: string;
    readonly title: string;
    readonly url?: string;
  }[];
  readonly locale: string;
  /**
   * What the composing server must see and the device must not: a missing-key marker (`⟦key⟧`),
   * and a `renotify` dropped for want of a `tag`. Never serialized — `serializePushMessage` picks
   * the wire fields by name.
   */
  readonly warnings: readonly string[];
}

const MISSING_MARKER = '⟦';

export function renderPushPayload(
  payload: PushPayload,
  locale: string,
  translate: Translate,
): RenderedNotification {
  const warnings: string[] = [];
  const render = (key: string): string => {
    const value = translate(key, payload.params);
    if (value.startsWith(MISSING_MARKER)) {
      warnings.push(`missing ${locale} translation for ${key}`);
    }
    return value;
  };

  // `renotify` means "replace the notification carrying this tag and alert again", so the spec
  // gives it no meaning without one: `showNotification` REJECTS with a `TypeError` and the device
  // shows nothing at all. Dropped here rather than passed on, and reported rather than dropped in
  // silence — a flag whose only effect is that the notification disappears is the shape this
  // repository keeps re-shipping (`jobs.driver`, `PwaConfig.installPrompt`).
  //
  // The test is EMPTINESS, not presence: `tag` defaults to the empty DOMString in
  // `NotificationOptions`, so `tag: ''` is the very pair the spec rejects and `!== undefined`
  // waved it through — the guard reintroducing the `TypeError` it exists to prevent. `''` is also
  // what a composing server produces from an unset collapse key, which is the common case.
  const tag = payload.tag === undefined || payload.tag === '' ? undefined : payload.tag;
  const renotify = (payload.renotify ?? false) && tag !== undefined;
  if (payload.renotify === true && tag === undefined) {
    warnings.push(`renotify needs a tag to replace — dropped for ${payload.titleKey}`);
  }

  return {
    title: render(payload.titleKey),
    body: render(payload.bodyKey),
    url: payload.url,
    tag: tag ?? null,
    icon: payload.icon ?? null,
    badge: payload.badge ?? null,
    renotify,
    requireInteraction: payload.requireInteraction ?? false,
    actions: (payload.actions ?? []).map((action) => ({
      action: action.action,
      title: render(action.titleKey),
      ...(action.url === undefined ? {} : { url: action.url }),
    })),
    locale,
    warnings,
  };
}

/** The wire body the SW receives. Rendered server-side so the SW ships no catalog. */
export function serializePushMessage(notification: RenderedNotification): string {
  return JSON.stringify({
    title: notification.title,
    body: notification.body,
    url: notification.url,
    tag: notification.tag,
    icon: notification.icon,
    badge: notification.badge,
    renotify: notification.renotify,
    requireInteraction: notification.requireInteraction,
    actions: notification.actions,
    lang: notification.locale,
  });
}

export interface PushSourceOptions {
  readonly defaultIcon?: string;
  readonly defaultBadge?: string;
  /** Emit `navigator.setAppBadge` calls — gated by the `badging` capability. */
  readonly badging?: boolean;
}

/** Emitted into `sw.js` only when the `push` capability is on. */
export function pushSource(options: PushSourceOptions = {}): string {
  const icon = JSON.stringify(options.defaultIcon ?? '/icons/icon-192.png');
  const badge = JSON.stringify(options.defaultBadge ?? '/icons/icon-mono-512.png');
  const badging = options.badging === true;

  return `
// Parsed INSIDE waitUntil: json() on a body that is not JSON threw out of the listener before it
// was extended, and nothing was shown. Plain text is the body; JSON that is no object reads as {}.
function pushData(event){
  if(!event.data)return {};
  let v;
  try{v=event.data.json()}catch(e){return {body:event.data.text()}}
  return v!==null&&typeof v==='object'&&!Array.isArray(v)?v:{}
}
self.addEventListener('push',(event)=>{
  event.waitUntil((async()=>{
    const d=pushData(event);
    // renotify needs the tag: showNotification rejects with a TypeError when the flag is set and
    // the tag is empty, and the device shows nothing. renderPushPayload refuses the pair too, but a
    // push body is composed by whatever holds the VAPID key, so this is the last guard there is.
    // A NON-EMPTY STRING, never truthiness: WebIDL converts every tag to a DOMString, and [] and {}
    // are truthy in JS while converting to '' and '[object Object]'. !!d.tag therefore enabled
    // renotify for a JSON [] whose converted tag is empty — the rejection this line exists to avoid.
    const tg=typeof d.tag==='string'&&d.tag!==''?d.tag:undefined;
    // A button's url rides in data: notificationclick sees the notification, never the push body.
    const acts=Array.isArray(d.actions)?d.actions:[],au={};
    for(const a of acts)if(a&&typeof a.action==='string'&&typeof a.url==='string')au[a.action]=a.url;
    const opts={body:d.body||'',icon:d.icon||${icon},badge:d.badge||${badge},
      tag:tg,renotify:!!d.renotify&&tg!==undefined,requireInteraction:!!d.requireInteraction,
      lang:d.lang||undefined,actions:acts,data:{url:d.url||'/',actions:au}};
    await self.registration.showNotification(d.title||'',opts);${
      badging ? '\n    if(navigator.setAppBadge)await navigator.setAppBadge();' : ''
    }
  })());
});
// A tap opens THIS app only: the URL comes from the push body, whoever composed it. Another host, a
// non-http scheme, a malformed URL or a non-string opens the app's root instead.
function tapTarget(raw){
  const root=new URL('/',self.location.origin).href;
  if(typeof raw!=='string')return root;
  try{const u=new URL(raw,self.location.origin);return u.origin===self.location.origin?u.href:root}
  catch(e){return root}
}
self.addEventListener('notificationclick',(event)=>{
  event.notification.close();
  // PushPayload.url is a PATH and WindowClient.url is absolute, so the comparison below is only
  // ever true after resolving — unresolved it matched no client at all and every tap opened a
  // second window on an app the user already had open. Same resolve as the fetch block's.
  // A button opens its own url when it has one; own-property only, so an action named
  // 'constructor' never reads Object's prototype. Every other tap opens the payload's url.
  const n=event.notification.data||{},m=n.actions;
  const url=tapTarget(event.action&&m&&Object.hasOwn(m,event.action)?m[event.action]:n.url);
  event.waitUntil(clients.matchAll({type:'window',includeUncontrolled:true}).then((ws)=>{
    for(const w of ws){if(w.url===url&&'focus'in w)return w.focus()}
    return clients.openWindow(url)
  }));
});`.trim();
}

/**
 * Client-side subscribe. The locale travels with the subscription, by design. An existing
 * subscription is reused UNLESS it was made with another server key (a VAPID rotation): no message
 * signed with this one reaches it, so it is unsubscribed and replaced — `subscribeToPush`'s rule
 * (`push-client.ts`), emitted here because this source is a module of its own with no import.
 */
export function subscribeSource(vapid: VapidConfig): string {
  return `
function madeWith(sub,key){
  const held=sub.options&&sub.options.applicationServerKey;
  if(!held)return true;
  const s=key.replace(/-/g,'+').replace(/_/g,'/'),bin=atob(s.padEnd(s.length+(4-s.length%4)%4,'='));
  const b=new Uint8Array(held);
  if(b.length!==bin.length)return false;
  for(let i=0;i<b.length;i++)if(b[i]!==bin.charCodeAt(i))return false;
  return true
}
export async function subscribePush(registration,locale,timeZone){
  const key=${JSON.stringify(vapid.publicKey)};
  let existing=await registration.pushManager.getSubscription();
  if(existing&&!madeWith(existing,key)){await existing.unsubscribe();existing=null}
  if(existing)return {subscription:existing.toJSON(),locale,timeZone};
  const sub=await registration.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:key});
  return {subscription:sub.toJSON(),locale,timeZone}
}`.trim();
}
