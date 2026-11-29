/** Where a source sits in the evidentiary hierarchy. */
export type SourceClass = 'satoshi-primary' | 'spec' | 'later-commentary' | 'historical-record' | 'news' | 'directory';

export interface Citation {
  label: string;
  /** Human-readable source title, when known. */
  title?: string;
  /** Real, clickable web URL — never an internal locator. Omitted when none exists. */
  url?: string;
  /** Short excerpt from the source, for the citation detail panel. */
  excerpt?: string;
  /** ISO date (YYYY-MM-DD or full) when known — shown above Quoted remarks. */
  date?: string;
  /** Evidentiary class — drives the provenance chip in the UI. */
  sourceClass?: SourceClass;
}

export type MessageRole = 'user' | 'assistant';

export interface Message {
  id: string;
  role: MessageRole;
  content: string;
  ts: number;
  citations?: Citation[];
  /** Witty error code when this assistant message is an error rather than an answer. */
  errorCode?: string;
  /** True while tokens are still arriving. */
  streaming?: boolean;
  /** True when the server's review pass replaced the streamed answer with a refined version. */
  revised?: boolean;
  /** Retrieval path the answer was grounded in (provenance badge). */
  mode?: GroundingMode;
  /** True when nothing in the record matched and the answer is the model's general knowledge. */
  general?: boolean;
  /** Up to three suggested next questions, derived server-side from the sources used. */
  followUps?: string[];
  /** The user's thumbs rating for this answer, if any (stored locally only). */
  rating?: 'up' | 'down';
}

export type GroundingMode = 'mcp' | 'corpus' | 'reference' | 'none';

/** Answer depth the user can choose; sent with each chat request. */
export type Depth = 'default' | 'beginner' | 'developer' | 'historian' | 'indepth';

export interface Thread {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messages: Message[];
}

export interface AttachedImage {
  /** Base64 without the data-URL prefix. */
  data: string;
  mimeType: 'image/jpeg' | 'image/png' | 'image/webp';
  /** Object URL for the preview chip. */
  previewUrl: string;
  name: string;
}

export type AwakeState = 'awake' | 'asleep' | 'unconfigured';

export interface StatusResponse {
  state: AwakeState;
  retryAfter?: string;
  sleepLines?: string[];
  /** ISO date the pinned Satoshi corpus snapshot was last refreshed, when known. */
  corpusUpdated?: string;
}

export type ActivityKind = 'posts' | 'emails';

export type SubjectId = 'satoshi' | 'wright' | 'kleiman';

export interface ActivityPoint {
  date: string;
  kind: string;
  title: string;
  url: string;
}

export interface SubjectActivity {
  id: SubjectId;
  label: string;
  total: number;
  byKind: { emails: number; posts: number };
  points: ActivityPoint[];
}

export interface ActivityResponse {
  generatedAt: string;
  subjects: SubjectActivity[];
}

/** @deprecated Use ActivityResponse. Kept as an alias for existing imports. */
export type SatoshiActivityResponse = ActivityResponse;
