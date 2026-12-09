import { useCallback, useEffect, useState } from 'react';
import { api } from './api';

/** unsupported: this browser can't do Web Push. blocked: the user denied permission in the browser. */
export type PushState = 'loading' | 'unsupported' | 'blocked' | 'off' | 'on';

const supported = () =>
  typeof window !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

const keyBytes = (b64: string) => {
  const bin = atob(b64.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (b64.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
};

async function registration() {
  return navigator.serviceWorker.register('/sw.js');
}

async function currentSubscription() {
  const reg = await navigator.serviceWorker.getRegistration('/');
  return (await reg?.pushManager.getSubscription()) ?? null;
}

/** Whether this browser gets comment notifications, and switches to turn them on/off. */
export function usePushNotifications() {
  const [state, setState] = useState<PushState>('loading');
  const [error, setError] = useState('');

  const refresh = useCallback(async () => {
    if (!supported()) return setState('unsupported');
    if (Notification.permission === 'denied') return setState('blocked');
    const sub = await currentSubscription().catch(() => null);
    if (sub) {
      // Re-register in case the server forgot it (e.g. data reset); cheap and idempotent.
      api('/push/subscribe', { method: 'POST', body: sub.toJSON() }).catch(() => {});
    }
    setState(sub ? 'on' : 'off');
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const enable = useCallback(async () => {
    setError('');
    try {
      // Must run straight from the click: browsers only show the permission prompt for a user gesture.
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') return setState(permission === 'denied' ? 'blocked' : 'off');
      const reg = await registration();
      await navigator.serviceWorker.ready;
      const { publicKey } = await api<{ publicKey: string }>('/push/key');
      let sub = await reg.pushManager.getSubscription();
      if (sub) await sub.unsubscribe(); // may belong to an older server key
      sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) });
      await api('/push/subscribe', { method: 'POST', body: sub.toJSON() });
      setState('on');
      await api('/push/test', { method: 'POST', body: { endpoint: sub.endpoint } }).catch(() => {});
    } catch (e) {
      setError((e as Error).message || 'Couldn’t turn on notifications');
      refresh();
    }
  }, [refresh]);

  const disable = useCallback(async () => {
    setError('');
    const sub = await currentSubscription().catch(() => null);
    if (sub) {
      await api('/push/unsubscribe', { method: 'POST', body: { endpoint: sub.endpoint } }).catch(() => {});
      await sub.unsubscribe().catch(() => {});
    }
    setState('off');
  }, []);

  return { state, error, enable, disable };
}
