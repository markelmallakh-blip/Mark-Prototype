import type { ReactNode } from 'react';
import { DEVICES, STATUS_BAR, type Device } from '../../../shared/types';

// Frame geometry in CSS px at 100% zoom. The screen area is exactly the device viewport.
const MAC = { bezelX: 20, bezelTop: 24, bezelBottom: 24, baseOverhang: 92, baseH: 24 };
const PHONE = { bezel: 14, button: 3 };

export function frameSize(device: Device) {
  const { width, height } = DEVICES[device];
  if (device === 'desktop') {
    const lidW = width + MAC.bezelX * 2;
    return { w: lidW + MAC.baseOverhang * 2, h: height + MAC.bezelTop + MAC.bezelBottom + MAC.baseH };
  }
  return { w: width + PHONE.bezel * 2 + PHONE.button * 2, h: height + PHONE.bezel * 2 };
}

/** Black or white status-bar content, whichever reads better on `color`. */
function isLight(color: string) {
  const ctx = document.createElement('canvas').getContext('2d');
  if (!ctx) return true;
  ctx.fillStyle = '#ffffff';
  ctx.fillStyle = color; // the browser normalises any CSS color to #rrggbb
  const hex = ctx.fillStyle;
  if (!/^#[0-9a-f]{6}$/i.test(hex)) return true;
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.6;
}

function StatusBar({ color }: { color: string }) {
  const ink = isLight(color) ? '#0a0a0a' : '#ffffff';
  return (
    <div
      className="pointer-events-none absolute inset-x-0 top-0 z-10 flex items-center justify-between transition-colors duration-300"
      style={{ height: STATUS_BAR, background: color, color: ink, padding: '4px 34px 0 46px' }}
      aria-hidden
    >
      <span style={{ font: '600 17px/1 -apple-system,BlinkMacSystemFont,"SF Pro Text",sans-serif', letterSpacing: '-0.01em' }}>9:41</span>
      <span className="absolute left-1/2 top-[11px] h-[36px] w-[124px] -translate-x-1/2 rounded-full bg-black" />
      <span className="flex items-center gap-[7px]">
        <svg width="19" height="12" viewBox="0 0 19 12" fill="currentColor">
          <rect x="0" y="7.5" width="3.2" height="4.5" rx="1" />
          <rect x="5" y="5" width="3.2" height="7" rx="1" />
          <rect x="10" y="2.5" width="3.2" height="9.5" rx="1" />
          <rect x="15" y="0" width="3.2" height="12" rx="1" />
        </svg>
        <svg width="17" height="12" viewBox="0 0 17 12" fill="currentColor">
          <path d="M8.5 2.3c2.5 0 4.8 1 6.5 2.6l1.3-1.3A11 11 0 0 0 8.5.4 11 11 0 0 0 .7 3.6L2 4.9a9.2 9.2 0 0 1 6.5-2.6Z" />
          <path d="M8.5 5.9c1.5 0 2.9.6 3.9 1.6l1.3-1.3a7.3 7.3 0 0 0-10.4 0l1.3 1.3a5.5 5.5 0 0 1 3.9-1.6Z" />
          <path d="M8.5 9.4c.6 0 1.1.2 1.5.6L8.5 11.6 7 10c.4-.4.9-.6 1.5-.6Z" />
        </svg>
        <svg width="27" height="13" viewBox="0 0 27 13" fill="none">
          <rect x="0.5" y="0.5" width="23" height="12" rx="3.8" stroke="currentColor" opacity="0.4" />
          <rect x="2" y="2" width="20" height="9" rx="2.5" fill="currentColor" />
          <path d="M25 4.5v4c.8-.3 1.4-1.1 1.4-2s-.6-1.7-1.4-2Z" fill="currentColor" opacity="0.45" />
        </svg>
      </span>
    </div>
  );
}

export function DeviceFrame({ device, statusColor = '#ffffff', children }: { device: Device; statusColor?: string; children: ReactNode }) {
  const { width, height } = DEVICES[device];
  const size = frameSize(device);

  if (device === 'desktop') {
    const lidW = width + MAC.bezelX * 2;
    const lidH = height + MAC.bezelTop + MAC.bezelBottom;
    return (
      <div className="relative" style={{ width: size.w, height: size.h }}>
        <div
          className="absolute"
          style={{
            left: MAC.baseOverhang,
            top: 0,
            width: lidW,
            height: lidH,
            borderRadius: '28px 28px 8px 8px',
            background: '#0a0a0b',
            boxShadow: 'inset 0 0 0 2px #2c2d31, 0 0 0 1.5px #74767c, 0 60px 120px -20px rgba(0,0,0,.65)',
          }}
        >
          <span className="absolute left-1/2 top-[9px] size-[7px] -translate-x-1/2 rounded-full bg-[#1d1e22] ring-1 ring-[#2f3036]" />
          <div
            className="absolute overflow-hidden bg-white"
            style={{ left: MAC.bezelX, top: MAC.bezelTop, width, height, borderRadius: 6 }}
          >
            {children}
          </div>
        </div>
        <div
          className="absolute left-0"
          style={{
            top: lidH - 2,
            width: size.w,
            height: MAC.baseH,
            borderRadius: '3px 3px 20px 20px / 3px 3px 22px 22px',
            background: 'linear-gradient(180deg,#eceef0 0%,#c7c9cd 42%,#9a9ca1 100%)',
            boxShadow: '0 30px 60px -18px rgba(0,0,0,.6)',
          }}
        >
          <span
            className="absolute left-1/2 top-0 -translate-x-1/2"
            style={{ width: 280, height: 11, borderRadius: '0 0 14px 14px', background: 'linear-gradient(180deg,#9fa1a6,#c9cbcf)' }}
          />
        </div>
      </div>
    );
  }

  const bodyW = width + PHONE.bezel * 2;
  return (
    <div className="relative" style={{ width: size.w, height: size.h }}>
      {/* side buttons */}
      <span className="absolute left-0 w-[4px] rounded-l bg-[#2a2b2f]" style={{ top: 190, height: 36 }} />
      <span className="absolute left-0 w-[4px] rounded-l bg-[#2a2b2f]" style={{ top: 256, height: 66 }} />
      <span className="absolute left-0 w-[4px] rounded-l bg-[#2a2b2f]" style={{ top: 336, height: 66 }} />
      <span className="absolute right-0 w-[4px] rounded-r bg-[#2a2b2f]" style={{ top: 290, height: 104 }} />
      <div
        className="absolute top-0"
        style={{
          left: PHONE.button,
          width: bodyW,
          height: size.h,
          borderRadius: 72,
          background: '#0a0a0b',
          boxShadow: 'inset 0 0 0 2px #3b3c41, 0 0 0 1.5px #5b5d63, 0 60px 120px -20px rgba(0,0,0,.65)',
        }}
      >
        <div
          className="absolute overflow-hidden bg-white"
          style={{ left: PHONE.bezel, top: PHONE.bezel, width, height, borderRadius: 58 }}
        >
          <StatusBar color={statusColor} />
          {/* The site starts below the status bar, like on a real phone, so the notch never covers it. */}
          <div className="absolute inset-x-0 bottom-0" style={{ top: STATUS_BAR }}>
            {children}
          </div>
        </div>
      </div>
    </div>
  );
}
