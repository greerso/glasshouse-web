import * as Sentry from '@sentry/node';
import type { ErrorEvent, ExhaustiveDataCollection } from '@sentry/node';

type SentryQueryParams = NonNullable<NonNullable<ErrorEvent['request']>['query_string']>;

const REDACTED = '[Filtered]';

const SENSITIVE_KEY_PATTERN =
  /authorization|cookie|token|secret|password|passwd|api[-_]?key|session|credential|private[-_]?key|jwt|bearer|csrf|xsrf|email/i;

const INLINE_SECRET_PATTERNS: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  {
    pattern: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi,
    replacement: `$1 ${REDACTED}`,
  },
  {
    pattern:
      /\b((?:__Secure-|__Host-)?(?:authjs|next-auth)\.session-token|(?:(?:session|access|refresh|csrf|api)[_-]?)?token|api[_-]?key|password|secret|email)=([^;\s&]+)/gi,
    replacement: `$1=${REDACTED}`,
  },
];

export interface OwleeRequestInfo {
  path: string;
  method: string;
}

export interface OwleeRequestContext {
  routerKind: string;
  routePath: string;
  routeType: string;
  renderSource?: string;
  revalidateReason?: string;
}

function normalizeNonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export function resolveOwleeDsn(
  envSource: Record<string, string | undefined> = process.env
): string | undefined {
  return (
    normalizeNonEmpty(envSource.OWLEE_SENTRY_DSN) ??
    normalizeNonEmpty(envSource.SENTRY_DSN)
  );
}

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(key);
}

function scrubString(value: string): string {
  let result = value;
  for (const { pattern, replacement } of INLINE_SECRET_PATTERNS) {
    result = result.replace(pattern, replacement);
  }
  return result;
}

function scrubSearchParams(rawQuery: string): string {
  const hadLeadingQuestionMark = rawQuery.startsWith('?');
  const params = new URLSearchParams(hadLeadingQuestionMark ? rawQuery.slice(1) : rawQuery);
  const scrubbed = new URLSearchParams();

  params.forEach((value, key) => {
    scrubbed.append(key, isSensitiveKey(key) ? REDACTED : scrubString(value));
  });

  const serialized = scrubbed.toString();
  return hadLeadingQuestionMark && serialized ? `?${serialized}` : serialized;
}

function scrubUrl(rawUrl: string): string {
  try {
    const isRelative = rawUrl.startsWith('/') && !rawUrl.startsWith('//');
    const parsed = new URL(rawUrl, isRelative ? 'http://localhost' : undefined);

    if (parsed.username) {
      parsed.username = REDACTED;
    }
    if (parsed.password) {
      parsed.password = REDACTED;
    }

    if (parsed.search) {
      const nextParams = new URLSearchParams();
      parsed.searchParams.forEach((value, key) => {
        nextParams.append(key, isSensitiveKey(key) ? REDACTED : scrubString(value));
      });
      const qs = nextParams.toString();
      parsed.search = qs ? `?${qs}` : '';
    }

    if (isRelative) {
      return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    }
    return parsed.toString();
  } catch {
    const queryIndex = rawUrl.indexOf('?');
    if (queryIndex === -1) {
      return scrubString(rawUrl);
    }
    const base = scrubString(rawUrl.slice(0, queryIndex));
    const query = scrubSearchParams(rawUrl.slice(queryIndex + 1));
    return query ? `${base}?${query}` : base;
  }
}

function scrubQueryParams(query: SentryQueryParams): SentryQueryParams {
  if (typeof query === 'string') {
    return scrubSearchParams(query);
  }
  if (Array.isArray(query)) {
    return query.map(([key, value]): [string, string] => [
      key,
      isSensitiveKey(key) ? REDACTED : scrubString(value),
    ]);
  }
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(query)) {
    result[key] = isSensitiveKey(key) ? REDACTED : scrubString(value);
  }
  return result;
}

function scrubHeaders(headers: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (isSensitiveKey(key)) {
      continue;
    }
    result[key] = scrubString(value);
  }
  return result;
}

function scrubUnknown(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') {
    return scrubString(value);
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (value instanceof RegExp) {
    return value.toString();
  }
  if (value instanceof Error) {
    return {
      name: value.name,
      message: scrubString(value.message),
    };
  }
  if (seen.has(value)) {
    return '[Circular]';
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => scrubUnknown(item, seen));
  }

  const record = value as Record<string, unknown>;
  const scrubbed: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) {
    if (isSensitiveKey(key)) {
      scrubbed[key] = REDACTED;
    } else {
      scrubbed[key] = scrubUnknown(entry, seen);
    }
  }
  return scrubbed;
}

export function scrubOwleeEvent(event: ErrorEvent): ErrorEvent {
  if (event.user) {
    delete event.user;
  }

  if (event.request) {
    if (event.request.cookies) {
      delete event.request.cookies;
    }
    if (event.request.headers) {
      event.request.headers = scrubHeaders(event.request.headers);
    }
    if (event.request.url) {
      event.request.url = scrubUrl(event.request.url);
    }
    if (event.request.query_string !== undefined) {
      event.request.query_string = scrubQueryParams(event.request.query_string);
    }
    if (event.request.data !== undefined) {
      event.request.data = scrubUnknown(event.request.data);
    }
  }

  if (event.extra) {
    event.extra = scrubUnknown(event.extra) as Record<string, unknown>;
  }

  if (event.contexts) {
    const nextContexts: Record<string, Record<string, unknown> | undefined> = {};
    for (const [contextKey, contextValue] of Object.entries(event.contexts)) {
      nextContexts[contextKey] = contextValue
        ? (scrubUnknown(contextValue) as Record<string, unknown>)
        : contextValue;
    }
    event.contexts = nextContexts;
  }

  if (event.tags) {
    const nextTags: NonNullable<ErrorEvent['tags']> = {};
    for (const [key, value] of Object.entries(event.tags)) {
      if (isSensitiveKey(key)) {
        nextTags[key] = REDACTED;
      } else if (typeof value === 'string') {
        nextTags[key] = scrubString(value);
      } else {
        nextTags[key] = value;
      }
    }
    event.tags = nextTags;
  }

  if (event.breadcrumbs) {
    event.breadcrumbs = event.breadcrumbs.map((breadcrumb) => ({
      ...breadcrumb,
      message: breadcrumb.message ? scrubString(breadcrumb.message) : breadcrumb.message,
      data: breadcrumb.data
        ? (scrubUnknown(breadcrumb.data) as Record<string, unknown>)
        : breadcrumb.data,
    }));
  }

  if (event.message) {
    event.message = scrubString(event.message);
  }

  if (event.exception?.values) {
    event.exception.values = event.exception.values.map((exceptionValue) => ({
      ...exceptionValue,
      value: exceptionValue.value ? scrubString(exceptionValue.value) : exceptionValue.value,
    }));
  }

  return event;
}

export function initOwlee(
  envSource: Record<string, string | undefined> = process.env
): boolean {
  const dsn = resolveOwleeDsn(envSource);
  if (!dsn || Sentry.isInitialized()) {
    return false;
  }

  const environment =
    normalizeNonEmpty(envSource.DEPLOYMENT_ENV) ??
    normalizeNonEmpty(envSource.NODE_ENV) ??
    'production';

  const release =
    normalizeNonEmpty(envSource.NEXT_PUBLIC_BUILD_COMMIT_SHA) ??
    normalizeNonEmpty(envSource.SOURCE_COMMIT);

  // Sentry v11 replaced sendDefaultPii with explicit dataCollection controls
  // (where PII/headers/cookies/bodies default to true). Disable all of them
  // so no user PII, cookies, headers, query params, or payloads leave the app.
  const dataCollection: ExhaustiveDataCollection = {
    userInfo: false,
    cookies: false,
    httpHeaders: false,
    httpBodies: [],
    urlQueryParams: false,
    graphQL: { document: false, variables: false },
    genAI: { inputs: false, outputs: false },
    mcp: { inputs: false, outputs: false },
    databaseQueryData: false,
    queues: false,
    stackFrameVariables: false,
    frameContextLines: 5,
  };

  try {
    Sentry.init({
      dsn,
      environment,
      release,
      dataCollection,
      tracesSampleRate: 0,
      enableOpenTelemetrySetup: false,
      enableRuntimeChannelInjection: false,
      beforeSend: (event) => scrubOwleeEvent(event),
    });
    return true;
  } catch (error) {
    console.error('[owlee] failed to initialize:', error);
    return false;
  }
}

export function captureOwleeRequestError(
  error: unknown,
  request: OwleeRequestInfo,
  context: OwleeRequestContext
): void {
  if (!Sentry.isInitialized()) {
    return;
  }

  const digest =
    typeof error === 'object' && error !== null && 'digest' in error
      ? (error as { digest?: unknown }).digest
      : undefined;

  Sentry.withScope((scope) => {
    scope.setTag('next.router_kind', context.routerKind);
    scope.setTag('next.route_type', context.routeType);
    scope.setTag('next.route_path', context.routePath);
    scope.setTag('http.method', request.method);

    scope.setContext('nextRequest', {
      method: request.method,
      path: scrubUrl(request.path),
      routePath: context.routePath,
      routeType: context.routeType,
      routerKind: context.routerKind,
      digest: typeof digest === 'string' ? digest : undefined,
      renderSource: context.renderSource,
      revalidateReason: context.revalidateReason,
    });

    Sentry.captureException(error);
  });
}
