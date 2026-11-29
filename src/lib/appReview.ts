import { isNative } from './runtime';

/* "Rate Lexistencehub": the store's own review sheet (Google Play In-App Review,
   Apple SKStoreReviewController), asked for after a good moment - a level passed.

   The stores decide whether the sheet actually appears (Apple: at most 3 times a
   year) and never tell the app, so the app keeps its own, gentler limits:
     - only in the iOS / Android app
     - not before the student has passed WINS_NEEDED levels
     - not in the first MIN_DAYS days after the first passed level
     - at most once every GAP_DAYS days */

const KEY = 'lex_app_review_v1';
const WINS_NEEDED = 5;
const MIN_DAYS = 3;
const GAP_DAYS = 120;
const DAY = 24 * 60 * 60 * 1000;

interface ReviewState {
  wins: number;
  firstWinAt: number;
  lastAskedAt: number;
}

function load(): ReviewState {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? 'null');
    if (raw && typeof raw === 'object') {
      return { wins: Number(raw.wins) || 0, firstWinAt: Number(raw.firstWinAt) || 0, lastAskedAt: Number(raw.lastAskedAt) || 0 };
    }
  } catch { /* ignore */ }
  return { wins: 0, firstWinAt: 0, lastAskedAt: 0 };
}

function save(s: ReviewState) {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch { /* ignore */ }
}

/** Call when a level has been passed. Shows the review sheet when the moment is right. */
export function noteLevelPassed(now = Date.now()): void {
  if (!isNative) return;
  const s = load();
  s.wins += 1;
  if (!s.firstWinAt) s.firstWinAt = now;
  const ready =
    s.wins >= WINS_NEEDED && now - s.firstWinAt >= MIN_DAYS * DAY && (!s.lastAskedAt || now - s.lastAskedAt >= GAP_DAYS * DAY);
  if (ready) s.lastAskedAt = now;
  save(s);
  if (!ready) return;
  // A moment later, so the result screen is seen first.
  setTimeout(() => {
    import('@capacitor-community/in-app-review')
      .then(({ InAppReview }) => InAppReview.requestReview())
      .catch(() => { /* no store on this device: nothing to show */ });
  }, 1500);
}
