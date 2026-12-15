import { useEffect, useState } from 'react';

export type VoiceLanguagePref = 'ne' | 'en' | 'auto';

export const VOICE_LANG_STORAGE_KEY = 'nepal_legal_voice_lang_v1';
const VOICE_LANG_EVENT = 'nepal_legal_voice_lang_changed_v1';

export function getStoredVoiceLanguage(): VoiceLanguagePref {
  try {
    const raw = localStorage.getItem(VOICE_LANG_STORAGE_KEY);
    if (raw === 'ne' || raw === 'en' || raw === 'auto') {
      return raw;
    }
  } catch {
    // ignore storage failures
  }
  return 'ne';
}

export function setStoredVoiceLanguage(lang: VoiceLanguagePref): void {
  try {
    localStorage.setItem(VOICE_LANG_STORAGE_KEY, lang);
  } catch {
    // ignore storage failures
  }
  try {
    window.dispatchEvent(new CustomEvent<VoiceLanguagePref>(VOICE_LANG_EVENT, { detail: lang }));
  } catch {
    // ignore event dispatch errors
  }
}

export function useVoiceLanguagePreference(): [VoiceLanguagePref, (lang: VoiceLanguagePref) => void] {
  const [voiceLang, setVoiceLangState] = useState<VoiceLanguagePref>(() => getStoredVoiceLanguage());

  useEffect(() => {
    const onCustomEvent = (event: Event) => {
      const detail = (event as CustomEvent<VoiceLanguagePref>).detail;
      if (detail === 'ne' || detail === 'en' || detail === 'auto') {
        setVoiceLangState(detail);
      } else {
        setVoiceLangState(getStoredVoiceLanguage());
      }
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === VOICE_LANG_STORAGE_KEY) {
        setVoiceLangState(getStoredVoiceLanguage());
      }
    };
    window.addEventListener(VOICE_LANG_EVENT, onCustomEvent);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(VOICE_LANG_EVENT, onCustomEvent);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  const updateVoiceLang = (lang: VoiceLanguagePref) => {
    setVoiceLangState(lang);
    setStoredVoiceLanguage(lang);
  };

  return [voiceLang, updateVoiceLang];
}

export const VOICE_REPLY_STORAGE_KEY = 'nepal_legal_voice_reply_enabled_v1';
const VOICE_REPLY_EVENT = 'nepal_legal_voice_reply_changed_v1';

export function getStoredVoiceReplyEnabled(): boolean {
  try {
    const raw = localStorage.getItem(VOICE_REPLY_STORAGE_KEY);
    if (raw === '0' || raw === 'false') return false;
    if (raw === '1' || raw === 'true') return true;
  } catch {
    // ignore storage failures
  }
  return true;
}

export function setStoredVoiceReplyEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(VOICE_REPLY_STORAGE_KEY, enabled ? '1' : '0');
  } catch {
    // ignore storage failures
  }
  try {
    window.dispatchEvent(new CustomEvent<boolean>(VOICE_REPLY_EVENT, { detail: enabled }));
  } catch {
    // ignore event dispatch errors
  }
}

export function useVoiceReplyPreference(): [boolean, (enabled: boolean) => void] {
  const [enabled, setEnabledState] = useState<boolean>(() => getStoredVoiceReplyEnabled());

  useEffect(() => {
    const onCustomEvent = (event: Event) => {
      const detail = (event as CustomEvent<boolean>).detail;
      if (typeof detail === 'boolean') {
        setEnabledState(detail);
      } else {
        setEnabledState(getStoredVoiceReplyEnabled());
      }
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === VOICE_REPLY_STORAGE_KEY) {
        setEnabledState(getStoredVoiceReplyEnabled());
      }
    };
    window.addEventListener(VOICE_REPLY_EVENT, onCustomEvent);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(VOICE_REPLY_EVENT, onCustomEvent);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  const updateEnabled = (next: boolean) => {
    setEnabledState(next);
    setStoredVoiceReplyEnabled(next);
  };

  return [enabled, updateEnabled];
}

export type VoiceStylePref = 'nepali_documentary';

export const VOICE_STYLE_STORAGE_KEY = 'nepal_legal_voice_style_v5';
const VOICE_STYLE_EVENT = 'nepal_legal_voice_style_changed_v1';

export function isValidVoiceStyle(val: unknown): val is VoiceStylePref {
  return val === 'nepali_documentary';
}

export function getStoredVoiceStyle(): VoiceStylePref {
  return 'nepali_documentary';
}

export function setStoredVoiceStyle(_style: VoiceStylePref): void {
  try {
    localStorage.setItem(VOICE_STYLE_STORAGE_KEY, 'nepali_documentary');
  } catch {
    // ignore storage failures
  }
  try {
    window.dispatchEvent(
      new CustomEvent<VoiceStylePref>(VOICE_STYLE_EVENT, { detail: 'nepali_documentary' })
    );
  } catch {
    // ignore event dispatch errors
  }
}

export function useVoiceStylePreference(): [VoiceStylePref, (style: VoiceStylePref) => void] {
  const [style, setStyleState] = useState<VoiceStylePref>('nepali_documentary');

  useEffect(() => {
    const onCustomEvent = () => {
      setStyleState('nepali_documentary');
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === VOICE_STYLE_STORAGE_KEY) {
        setStyleState('nepali_documentary');
      }
    };
    window.addEventListener(VOICE_STYLE_EVENT, onCustomEvent);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(VOICE_STYLE_EVENT, onCustomEvent);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  const updateStyle = () => {
    setStyleState('nepali_documentary');
    setStoredVoiceStyle('nepali_documentary');
  };

  return [style, updateStyle];
}
