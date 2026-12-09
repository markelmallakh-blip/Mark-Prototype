import type { ReactNode } from 'react';
import { Bell, BellOff, LogOut } from 'lucide-react';
import { adminToken } from '../lib/api';
import { cn } from '../lib/format';
import { usePushNotifications } from '../lib/push';
import { BrandMark } from './BrandMark';

export function Shell({ children }: { children: ReactNode }) {
  function signOut() {
    adminToken.clear();
    location.reload();
  }
  return (
    <div className="flex h-full flex-col bg-spaceGrey">
      <header className="flex h-12 flex-none items-center gap-2.5 px-4 text-white">
        <BrandMark className="size-7 text-[13px]" />
        <span className="select-none text-[15px] font-extrabold tracking-[-0.03em]">
          Prototype<span className="text-brand">.</span>
        </span>
        <NotificationsButton />
        <button
          onClick={signOut}
          className="inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-semibold text-white/70 transition-colors hover:bg-white/10 hover:text-white"
        >
          <LogOut className="size-3.5" /> Sign out
        </button>
      </header>
      <main className="mx-2 mb-2 min-h-0 flex-1 overflow-auto rounded-xl bg-background">{children}</main>
    </div>
  );
}

/** Turns comment notifications on/off for this browser (shows up in macOS Notification Center). */
function NotificationsButton() {
  const { state, error, enable, disable } = usePushNotifications();
  if (state === 'loading' || state === 'unsupported') return <span className="ml-auto" />;
  const on = state === 'on';
  const title =
    state === 'blocked'
      ? 'Notifications are blocked for this site. Allow them in your browser’s site settings, then reload.'
      : error || (on ? 'You get a notification for every new comment. Click to turn off on this device.' : 'Get a notification on this device for every new comment');
  return (
    <button
      onClick={() => (on ? disable() : state === 'off' && enable())}
      title={title}
      className={cn(
        'ml-auto inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-semibold transition-colors',
        on ? 'text-brand hover:bg-white/10' : 'text-white/70 hover:bg-white/10 hover:text-white',
        state === 'blocked' && 'cursor-help text-amber-400/90 hover:text-amber-300',
      )}
    >
      {on ? <Bell className="size-3.5" /> : <BellOff className="size-3.5" />}
      {on ? 'Notifications on' : state === 'blocked' ? 'Notifications blocked' : 'Turn on notifications'}
    </button>
  );
}
