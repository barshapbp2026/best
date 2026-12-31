import React, { useEffect, useMemo, useState } from 'react';

export type AdsterraBannerSlot = 'header' | 'in-content' | 'footer' | 'sidebar';

interface AdsterraBannerProps {
  slot: AdsterraBannerSlot;
  className?: string;
}

interface BannerConfig {
  key: string;
  width: number;
  height: number;
  sizeClass: string;
}

const DESKTOP_BREAKPOINT_PX = 768;

const MOBILE_BANNER_CONFIG: BannerConfig = {
  key: 'c6cd23701a92f06b9a87dc5a88bae324',
  width: 300,
  height: 250,
  sizeClass: 'w-[300px] h-[250px]',
};

const DESKTOP_HORIZONTAL_CONFIG: BannerConfig = {
  key: '918f126fad94dbec5edaba9f360a32b8',
  width: 728,
  height: 90,
  sizeClass: 'w-[728px] h-[90px]',
};

const DESKTOP_SIDEBAR_CONFIG: BannerConfig = {
  key: '3e25feeba96ab869e84247468f0c9e4d',
  width: 160,
  height: 600,
  sizeClass: 'w-[160px] h-[600px]',
};

const PAGES_DEV_MOBILE_BANNER_CONFIG: BannerConfig = {
  key: '367d948ea1b8ff4014d8464e8dae13e3',
  width: 300,
  height: 250,
  sizeClass: 'w-[300px] h-[250px]',
};

const PAGES_DEV_DESKTOP_HORIZONTAL_CONFIG: BannerConfig = {
  key: 'da70d0827fcd7135e4aaa235dc0ca859',
  width: 728,
  height: 90,
  sizeClass: 'w-[728px] h-[90px]',
};

const PAGES_DEV_DESKTOP_SIDEBAR_CONFIG: BannerConfig = {
  key: '80d1e7fbb7e89dae6036601b53b41547',
  width: 160,
  height: 600,
  sizeClass: 'w-[160px] h-[600px]',
};

function isPagesDevHost(): boolean {
  if (typeof window === 'undefined') return false;
  return /(?:^|\.)pages\.dev$/i.test(window.location.hostname || '');
}

function getInitialIsDesktop(): boolean {
  if (typeof window === 'undefined') return true;
  return window.innerWidth >= DESKTOP_BREAKPOINT_PX;
}

export const AdsterraBanner: React.FC<AdsterraBannerProps> = ({
  slot,
  className = '',
}) => {
  const [isDesktop, setIsDesktop] = useState<boolean>(getInitialIsDesktop);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    let rafId: number | null = null;
    const handleResize = () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(() => {
        const nextDesktop = window.innerWidth >= DESKTOP_BREAKPOINT_PX;
        setIsDesktop(prev => (prev === nextDesktop ? prev : nextDesktop));
      });
    };
    handleResize();
    window.addEventListener('resize', handleResize);
    return () => {
      window.removeEventListener('resize', handleResize);
      if (rafId !== null) window.cancelAnimationFrame(rafId);
    };
  }, []);

  const config: BannerConfig = useMemo(() => {
    const pagesDev = isPagesDevHost();
    if (!isDesktop) return pagesDev ? PAGES_DEV_MOBILE_BANNER_CONFIG : MOBILE_BANNER_CONFIG;
    if (slot === 'sidebar') return pagesDev ? PAGES_DEV_DESKTOP_SIDEBAR_CONFIG : DESKTOP_SIDEBAR_CONFIG;
    return pagesDev ? PAGES_DEV_DESKTOP_HORIZONTAL_CONFIG : DESKTOP_HORIZONTAL_CONFIG;
  }, [isDesktop, slot]);

  const configuredAdHostUrl = String((import.meta as any).env?.VITE_AD_HOST_URL || '')
    .trim()
    .replace(/\/+$/, '');
  const externalAdHostUrl =
    configuredAdHostUrl && /^https?:\/\//i.test(configuredAdHostUrl)
      ? configuredAdHostUrl
      : 'https://merodafa-ads.pages.dev';
  const externalBannerSrc = useMemo(() => {
    if (!externalAdHostUrl || !/^https?:\/\//i.test(externalAdHostUrl)) return '';
    const bannerPath = /\.pages\.dev$/i.test(
      (() => {
        try {
          return new URL(externalAdHostUrl).hostname;
        } catch {
          return '';
        }
      })()
    )
      ? '/banner'
      : '/banner.html';
    return `${externalAdHostUrl}${bannerPath}?key=${encodeURIComponent(config.key)}`;
  }, [externalAdHostUrl, config.key]);

  const srcDoc = useMemo(() => {
    if (externalBannerSrc) return '';
    return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <style>
      html, body {
        margin: 0;
        padding: 0;
        width: ${config.width}px;
        height: ${config.height}px;
        overflow: hidden;
        background: transparent;
        display: flex;
        align-items: center;
        justify-content: center;
      }
    </style>
  </head>
  <body>
    <script>
      window.atOptions = {
        'key': '${config.key}',
        'format': 'iframe',
        'height': ${config.height},
        'width': ${config.width},
        'params': {}
      };
    </script>
    <script data-cfasync="false" src="https://bauval.org/22/${config.key}"></script>
  </body>
</html>`;
  }, [config, externalBannerSrc]);

  return (
    <aside
      aria-label="विज्ञापन • Advertisement"
      data-adsterra-slot={slot}
      className={`flex flex-col items-center justify-center my-4 w-full overflow-hidden ${className}`}
    >
      <span className="text-[11px] font-medium text-stone-500 mb-1.5 select-none">
        विज्ञापन • Advertisement
      </span>
      <div className="max-w-full overflow-x-auto flex items-center justify-center">
        <iframe
          key={`${slot}-${config.key}-${config.width}x${config.height}-${externalBannerSrc ? 'ext' : 'inline'}`}
          title={`Adsterra ${slot} banner`}
          {...(externalBannerSrc ? { src: externalBannerSrc } : { srcDoc })}
          width={config.width}
          height={config.height}
          scrolling="no"
          loading={slot === 'header' ? 'eager' : 'lazy'}
          referrerPolicy="no-referrer-when-downgrade"
          sandbox={
            externalBannerSrc
              ? 'allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-top-navigation-by-user-activation'
              : 'allow-scripts allow-popups allow-popups-to-escape-sandbox allow-top-navigation-by-user-activation'
          }
          className={`${config.sizeClass} border-0 overflow-hidden block shrink-0 bg-transparent`}
        />
      </div>
    </aside>
  );
};
