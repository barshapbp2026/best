import React, { useEffect, useRef } from 'react';

const NATIVE_CONTAINER_ID = 'container-84108699ef255177447a4c271b0f85ed';
const NATIVE_SCRIPT_URL = 'https://bauval.org/21/84108699ef255177447a4c271b0f85ed';

interface AdsterraNativeBannerProps {
  className?: string;
}

export const AdsterraNativeBanner: React.FC<AdsterraNativeBannerProps> = ({
  className = '',
}) => {
  const containerRef = useRef<HTMLDivElement>(null);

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
