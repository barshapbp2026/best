export type AdSlotId =
  | 'top-leaderboard'
  | 'in-content-banner'
  | 'bottom-rect-primary'
  | 'bottom-rect-secondary'
  | 'desktop-sidebar';

export interface AdSlotSpec {
  id: AdSlotId;
  slotNumberDeva: string;
  titleNe: string;
  placementNoteNe: string;
  desktopDimension: string;
  mobileDimension: string;
  minHeightClass: string;
  containerClass: string;
  minViewportWidthPx?: number;
  scriptUrl?: string;
  adsterraKey?: string;
  width?: number;
  height?: number;
}

const env = (import.meta as any).env || {};

export const SHOW_AD_SPACE_RESERVATIONS: boolean =
  String(env.VITE_SHOW_AD_PLACEHOLDERS || 'false').toLowerCase() !== 'false';

export const AD_SLOTS: Record<AdSlotId, AdSlotSpec> = {
  'top-leaderboard': {
    id: 'top-leaderboard',
    slotNumberDeva: '१',
    titleNe: 'शीर्ष लिडरबोर्ड (Top Leaderboard)',
    placementNoteNe: 'नेभिगेसन ट्याबमुनि र मुख्य सामग्रीमाथि',
    desktopDimension: '728×90 px',
    mobileDimension: '320×50 px',
    minHeightClass: 'min-h-[90px]',
    containerClass: 'w-full max-w-[970px] mx-auto',
    adsterraKey: '918f126fad94dbec5edaba9f360a32b8',
    scriptUrl: 'https://bauval.org/22/918f126fad94dbec5edaba9f360a32b8',
    width: 728,
    height: 90,
  },
  'in-content-banner': {
    id: 'in-content-banner',
    slotNumberDeva: '२',
    titleNe: 'दफा-सामग्री बीच ब्यानर (In-Content)',
    placementNoteNe: 'PDF कार्ड र दफा-सम्मत तालिका बीच',
    desktopDimension: '468×60 px',
    mobileDimension: '320×50 px',
    minHeightClass: 'min-h-[60px] sm:min-h-[90px]',
    containerClass: 'w-full max-w-[970px] mx-auto',
    adsterraKey: '09506e531fa6b409db931598cf7bd57a',
    scriptUrl: 'https://bauval.org/22/09506e531fa6b409db931598cf7bd57a',
    width: 468,
    height: 60,
  },
  'bottom-rect-primary': {
    id: 'bottom-rect-primary',
    slotNumberDeva: '३',
    titleNe: 'तल्लो सामग्री आयत (Bottom Rectangle १)',
    placementNoteNe: 'फुटरमाथि उच्च-CTR आयत स्थान',
    desktopDimension: '300×250 px',
    mobileDimension: '300×250 px',
    minHeightClass: 'min-h-[250px]',
    containerClass: 'w-full max-w-[336px] mx-auto',
    adsterraKey: 'c6cd23701a92f06b9a87dc5a88bae324',
    scriptUrl: 'https://bauval.org/22/c6cd23701a92f06b9a87dc5a88bae324',
    width: 300,
    height: 250,
  },
  'bottom-rect-secondary': {
    id: 'bottom-rect-secondary',
    slotNumberDeva: '४',
    titleNe: 'तल्लो सामग्री आयत (Bottom Rectangle २)',
    placementNoteNe: 'ट्याब्लेट/डेस्कटप दृश्याका लागि दोस्रो आयत स्थान',
    desktopDimension: '300×250 px',
    mobileDimension: 'ट्याब्लेट र डेस्कटप मात्र',
    minHeightClass: 'min-h-[250px]',
    containerClass: 'w-full max-w-[336px] mx-auto',
    minViewportWidthPx: 768,
    adsterraKey: 'c6cd23701a92f06b9a87dc5a88bae324',
    scriptUrl: 'https://bauval.org/22/c6cd23701a92f06b9a87dc5a88bae324',
    width: 300,
    height: 250,
  },
  'desktop-sidebar': {
    id: 'desktop-sidebar',
    slotNumberDeva: '५',
    titleNe: 'डेस्कटप स्टिकी साइडबार (Half-Page)',
    placementNoteNe: 'दस्तावेज पेजमा दायाँ किनारा',
    desktopDimension: '160×600 px',
    mobileDimension: 'फराकिलो डेस्कटप मात्र',
    minHeightClass: 'min-h-[600px]',
    containerClass: 'w-[300px]',
    minViewportWidthPx: 1360,
    adsterraKey: '3e25feeba96ab869e84247468f0c9e4d',
    scriptUrl: 'https://bauval.org/22/3e25feeba96ab869e84247468f0c9e4d',
    width: 160,
    height: 600,
  },
};
