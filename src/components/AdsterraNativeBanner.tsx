import React, { useEffect, useRef } from 'react';

const DEFAULT_NATIVE_KEY = '84108699ef255177447a4c271b0f85ed';
const PAGES_DEV_NATIVE_KEY = 'd62fd742c346dbaa821da594b1089829';

function getNativeAdConfig() {
  const isPagesDev =
    typeof window !== 'undefined' && /(?:^|\.)pages\.dev$/i.test(window.location.hostname || '');
  const key = isPagesDev ? PAGES_DEV_NATIVE_KEY : DEFAULT_NATIVE_KEY;
  return {
    containerId: `container-${key}`,
    scriptUrl: `https://bauval.org/21/${key}`,
  };
}

interface AdsterraNativeBannerProps {
  className?: string;
}

export const AdsterraNativeBanner: React.FC<AdsterraNativeBannerProps> = ({
  className = '',
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const { containerId: NATIVE_CONTAINER_ID, scriptUrl: NATIVE_SCRIPT_URL } = getNativeAdConfig();

  useEffect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') return;

    const existing = document.querySelector<HTMLScriptElement>(
      `script[data-adsterra-native="${NATIVE_CONTAINER_ID}"]`
    );
    if (existing) {
      return;
    }

    let cancelled = false;
    let injectedScript: HTMLScriptElement | null = null;
    let observer: IntersectionObserver | null = null;
    let idleId: number | null = null;
    let timerId: number | null = null;

    const win = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };

    const injectScript = () => {
      if (cancelled) return;
      if (
        document.querySelector<HTMLScriptElement>(
          `script[data-adsterra-native="${NATIVE_CONTAINER_ID}"]`
        )
      ) {
        return;
      }
      const script = document.createElement('script');
      script.async = true;
      script.defer = true;
      script.setAttribute('fetchpriority', 'high');
      script.setAttribute('data-cfasync', 'false');
      script.setAttribute('data-adsterra-native', NATIVE_CONTAINER_ID);
      script.src = NATIVE_SCRIPT_URL;
      const targetParent = containerRef.current?.parentNode || document.body;
      targetParent.appendChild(script);
      injectedScript = script;
    };

    const scheduleInject = () => {
      if (cancelled) return;
      if (typeof win.requestIdleCallback === 'function') {
        idleId = win.requestIdleCallback(injectScript, { timeout: 2500 });
      } else {
        timerId = window.setTimeout(injectScript, 1500);
      }
    };

    const target = containerRef.current;
    if (target && typeof IntersectionObserver === 'function') {
      observer = new IntersectionObserver(
        entries => {
          if (entries.some(e => e.isIntersecting)) {
            observer?.disconnect();
            observer = null;
            scheduleInject();
          }
        },
        { rootMargin: '200px 0px' }
      );
      observer.observe(target);
    } else {
      scheduleInject();
    }

    return () => {
      cancelled = true;
      if (observer) observer.disconnect();
      if (idleId !== null && typeof win.cancelIdleCallback === 'function') {
        win.cancelIdleCallback(idleId);
      }
      if (timerId !== null) window.clearTimeout(timerId);
      if (injectedScript?.parentNode) {
        injectedScript.parentNode.removeChild(injectedScript);
      }
      if (containerRef.current) {
        containerRef.current.innerHTML = '';
      }
    };
  }, []);

  return (
    <aside
      aria-label="विज्ञापन • Sponsored"
      className={`my-4 w-full rounded-xl border border-[#DDD6C9] bg-[#FFFEFA] px-4 py-3 shadow-2xs ${className}`}
    >
      <div className="flex items-center justify-between border-b border-[#EAE4D9] pb-1.5 mb-2">
        <span className="text-[11px] font-medium text-stone-500 select-none">
          विज्ञापन • Sponsored
        </span>
      </div>
      <div
        ref={containerRef}
        id={NATIVE_CONTAINER_ID}
        className="w-full min-h-[80px]"
      />
    </aside>
  );
};
