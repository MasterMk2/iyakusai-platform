import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { PUSH_KINDS, PUSH_LABEL_MAX, type PushCheckResponse, type PushKind, type PushMetaResponse, type PushTestResponse } from '../../shared/push.js';
import { DomainError, notFound, type User } from '../domain/types.js';
import { DEFAULT_PREFS } from './store.js';
import { PushService } from './service.js';
import { ENDPOINT_MAX } from './webpush.js';

// Browser routes of push notifications (2026-12-04), for committee members (no temporary staff). A person adds the
// device they are on, chooses the kinds for all their devices, removes devices and sends themselves a test. Without
// push.json only the meta route exists (enabled: false).

export interface PushRouteDeps {
  /** The signed-in committee member, or null for a person who may not have notifications. Throws when nobody is signed in. */
  viewer: (request: FastifyRequest) => User | null;
  /** The kinds this person can receive at all (by their permissions now). */
  kindsOf: (user: User) => PushKind[];
  parse: <T>(schema: z.ZodType<T>, value: unknown) => T;
}

const endpoint = z.string().min(1).max(ENDPOINT_MAX);
const subscribeBody = z.strictObject({
  endpoint,
  keys: z.strictObject({ p256dh: z.string().min(1).max(200), auth: z.string().min(1).max(100) }),
  label: z.string().max(PUSH_LABEL_MAX * 2),
});
const endpointBody = z.strictObject({ endpoint });
const prefsBody = z.strictObject({ prefs: z.strictObject(Object.fromEntries(PUSH_KINDS.map((k) => [k, z.boolean()])) as Record<PushKind, z.ZodBoolean>) });
const deviceParams = z.strictObject({ id: z.string().regex(/^ps_[0-9a-f]{16}$/) });

const OFF: PushMetaResponse = { enabled: false, publicKey: null, kinds: [], prefs: DEFAULT_PREFS, devices: [] };

export function registerPushRoutes(app: FastifyInstance, service: PushService | null, deps: PushRouteDeps): void {
  app.get('/api/push/meta', async (request): Promise<PushMetaResponse> => {
    const user = deps.viewer(request);
    return service && user ? meta(service, user) : OFF;
  });
  if (!service) return;

  const member = (request: FastifyRequest): User => {
    const user = deps.viewer(request);
    if (!user) throw new DomainError('forbidden', '通知は委員だけが使えます。');
    return user;
  };
  function meta(s: PushService, user: User): PushMetaResponse {
    return { enabled: true, publicKey: s.publicKey, kinds: deps.kindsOf(user), prefs: s.store.prefs(user.id), devices: s.store.devices(user.id) };
  }

  app.post('/api/push/subscriptions', async (request): Promise<PushMetaResponse> => {
    const user = member(request);
    const body = deps.parse(subscribeBody, request.body);
    const target = { endpoint: body.endpoint, p256dh: body.keys.p256dh, auth: body.keys.auth };
    const problem = PushService.problem(target);
    if (problem) throw new DomainError('validation', problem, { field: 'endpoint' });
    service.subscribe(user.id, target, body.label);
    return meta(service, user);
  });

  // Opening the app on a device that has a subscription: still the signed-in person's? A device someone else
  // turned on (a shared PC after a change of person) stops receiving their notices here.
  app.post('/api/push/subscriptions/check', async (request): Promise<PushCheckResponse> => {
    const user = member(request);
    const { endpoint: own } = deps.parse(endpointBody, request.body);
    const owner = service.store.ownerOf(own);
    if (owner === user.id) return { mine: true };
    if (owner !== null) service.store.removeEndpoint(own);
    return { mine: false };
  });

  // 「この端末の通知を止める」 and signing out: the device leaves whoever's list it was on.
  app.post('/api/push/subscriptions/remove', async (request): Promise<PushMetaResponse> => {
    const user = member(request);
    service.store.removeEndpoint(deps.parse(endpointBody, request.body).endpoint);
    return meta(service, user);
  });

  // 「すべての端末からログアウト」 and a new password (the other devices' sign-ins end): none of the person's other
  // devices receives their notices any more (a lost phone). `keep`: this device's endpoint, when it stays signed in.
  app.post('/api/push/subscriptions/remove-all', async (request): Promise<PushMetaResponse> => {
    const user = member(request);
    const { keep } = deps.parse(z.strictObject({ keep: endpoint.optional() }), request.body ?? {});
    const kept = keep && service.store.ownerOf(keep) === user.id ? keep : null;
    for (const target of service.store.targetsOf([user.id])) if (target.endpoint !== kept) service.store.removeById(target.id);
    return meta(service, user);
  });

  app.delete('/api/push/subscriptions/:id', async (request): Promise<PushMetaResponse> => {
    const user = member(request);
    if (!service.store.removeOwn(user.id, deps.parse(deviceParams, request.params).id)) throw notFound();
    return meta(service, user);
  });

  app.put('/api/push/prefs', async (request): Promise<PushMetaResponse> => {
    const user = member(request);
    service.store.setPrefs(user.id, deps.parse(prefsBody, request.body).prefs, new Date().toISOString());
    return meta(service, user);
  });

  app.post('/api/push/test', async (request): Promise<PushTestResponse> => {
    const user = member(request);
    deps.parse(z.strictObject({}), request.body ?? {});
    return service.test(user.id, { title: 'テスト通知', body: '医薬祭 委員会アプリからの通知はこのように届きます。', url: '/#/settings/notifications', tag: 'test' });
  });
}
