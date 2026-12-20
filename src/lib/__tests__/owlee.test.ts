import * as Sentry from '@sentry/node';
import type { ErrorEvent } from '@sentry/node';
import {
  captureOwleeRequestError,
  initOwlee,
  resolveOwleeDsn,
  scrubOwleeEvent,
} from '@/lib/owlee';

jest.mock('@sentry/node', () => ({
  init: jest.fn(),
  isInitialized: jest.fn(),
  captureException: jest.fn(),
  withScope: jest.fn(),
}));

const mockedSentry = Sentry as jest.Mocked<typeof Sentry>;

describe('owlee server-side error tracking', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedSentry.isInitialized.mockReturnValue(false);
  });

  describe('resolveOwleeDsn', () => {
    it('prefers OWLEE_SENTRY_DSN over SENTRY_DSN', () => {
      const dsn = resolveOwleeDsn({
        OWLEE_SENTRY_DSN: '  https://owlee-key@owlee.example.invalid/8  ',
        SENTRY_DSN: 'https://fallback-key@sentry.example.invalid/1',
      });

      expect(dsn).toBe('https://owlee-key@owlee.example.invalid/8');
    });

    it('falls back to SENTRY_DSN when OWLEE_SENTRY_DSN is unset or blank', () => {
      expect(
        resolveOwleeDsn({
          OWLEE_SENTRY_DSN: '   ',
          SENTRY_DSN: 'https://fallback-key@owlee.example.invalid/8',
        })
      ).toBe('https://fallback-key@owlee.example.invalid/8');

      expect(
        resolveOwleeDsn({
          SENTRY_DSN: 'https://fallback-key@owlee.example.invalid/8',
        })
      ).toBe('https://fallback-key@owlee.example.invalid/8');
    });

    it('returns undefined when neither DSN variable is set', () => {
      expect(resolveOwleeDsn({})).toBeUndefined();
      expect(resolveOwleeDsn({ OWLEE_SENTRY_DSN: '', SENTRY_DSN: '   ' })).toBeUndefined();
    });
  });

  describe('initOwlee', () => {
    it('is a complete no-op when neither DSN variable is set', () => {
      const initialized = initOwlee({});

      expect(initialized).toBe(false);
      expect(mockedSentry.init).not.toHaveBeenCalled();
    });

    it('initializes Sentry with privacy-safe options when OWLEE_SENTRY_DSN is set', () => {
      const initialized = initOwlee({
        OWLEE_SENTRY_DSN: 'https://test-key@owlee.example.invalid/8',
        DEPLOYMENT_ENV: 'staging',
        NEXT_PUBLIC_BUILD_COMMIT_SHA: 'abc1234',
      });

      expect(initialized).toBe(true);
      expect(mockedSentry.init).toHaveBeenCalledTimes(1);
      expect(mockedSentry.init).toHaveBeenCalledWith(
        expect.objectContaining({
          dsn: 'https://test-key@owlee.example.invalid/8',
          environment: 'staging',
          release: 'abc1234',
          dataCollection: expect.objectContaining({
            userInfo: false,
            cookies: false,
            httpHeaders: false,
            httpBodies: [],
            urlQueryParams: false,
          }),
          tracesSampleRate: 0,
          enableOpenTelemetrySetup: false,
          enableRuntimeChannelInjection: false,
          beforeSend: expect.any(Function),
        })
      );
    });

    it('falls back to SENTRY_DSN and SOURCE_COMMIT', () => {
      const initialized = initOwlee({
        SENTRY_DSN: 'https://fallback-key@owlee.example.invalid/8',
        NODE_ENV: 'production',
        SOURCE_COMMIT: 'def5678',
      });

      expect(initialized).toBe(true);
      expect(mockedSentry.init).toHaveBeenCalledWith(
        expect.objectContaining({
          dsn: 'https://fallback-key@owlee.example.invalid/8',
          environment: 'production',
          release: 'def5678',
        })
      );
    });

    it('does not re-initialize when Sentry is already initialized', () => {
      mockedSentry.isInitialized.mockReturnValue(true);

      const initialized = initOwlee({
        OWLEE_SENTRY_DSN: 'https://test-key@owlee.example.invalid/8',
      });

      expect(initialized).toBe(false);
      expect(mockedSentry.init).not.toHaveBeenCalled();
    });

    it('returns false without throwing if Sentry.init rejects a malformed DSN', () => {
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      mockedSentry.init.mockImplementationOnce(() => {
        throw new Error('Invalid Sentry Dsn');
      });

      const initialized = initOwlee({
        OWLEE_SENTRY_DSN: 'not-a-valid-dsn',
      });

      expect(initialized).toBe(false);
      expect(errorSpy).toHaveBeenCalledWith('[owlee] failed to initialize:', expect.any(Error));
      errorSpy.mockRestore();
    });
  });

  describe('captureOwleeRequestError', () => {
    it('is a no-op when Sentry is not initialized', () => {
      mockedSentry.isInitialized.mockReturnValue(false);

      captureOwleeRequestError(
        new Error('boom'),
        { method: 'GET', path: '/en/meetings?token=secret-value' },
        { routerKind: 'App Router', routePath: '/[locale]/meetings', routeType: 'render' }
      );

      expect(mockedSentry.withScope).not.toHaveBeenCalled();
      expect(mockedSentry.captureException).not.toHaveBeenCalled();
    });

    it('captures the error with scrubbed request context when initialized', () => {
      mockedSentry.isInitialized.mockReturnValue(true);
      const setTag = jest.fn();
      const setContext = jest.fn();
      mockedSentry.withScope.mockImplementation((arg1, arg2) => {
        const callback = typeof arg1 === 'function' ? arg1 : arg2;
        if (typeof callback !== 'function') {
          return undefined;
        }
        return callback({ setTag, setContext } as unknown as Sentry.Scope);
      });

      const err = Object.assign(new Error('db timeout'), { digest: 'digest-123' });
      captureOwleeRequestError(
        err,
        { method: 'POST', path: '/api/auth/callback?token=super-secret&city=thompsons-station' },
        {
          routerKind: 'App Router',
          routePath: '/api/auth/callback',
          routeType: 'route',
          renderSource: 'react-server-components',
        }
      );

      expect(setTag).toHaveBeenCalledWith('next.router_kind', 'App Router');
      expect(setTag).toHaveBeenCalledWith('next.route_type', 'route');
      expect(setTag).toHaveBeenCalledWith('next.route_path', '/api/auth/callback');
      expect(setTag).toHaveBeenCalledWith('http.method', 'POST');
      expect(setContext).toHaveBeenCalledWith(
        'nextRequest',
        expect.objectContaining({
          method: 'POST',
          routePath: '/api/auth/callback',
          digest: 'digest-123',
        })
      );

      const contextPayload = setContext.mock.calls[0][1] as { path: string };
      expect(contextPayload.path).not.toContain('super-secret');
      expect(contextPayload.path).toContain('city=thompsons-station');
      expect(mockedSentry.captureException).toHaveBeenCalledWith(err);
    });

    it('filters the email address from a magic-link callback path', () => {
      mockedSentry.isInitialized.mockReturnValue(true);
      const setContext = jest.fn();
      mockedSentry.withScope.mockImplementation((arg1, arg2) => {
        const callback = typeof arg1 === 'function' ? arg1 : arg2;
        if (typeof callback !== 'function') {
          return undefined;
        }
        return callback({ setTag: jest.fn(), setContext } as unknown as Sentry.Scope);
      });

      captureOwleeRequestError(
        new Error('db timeout'),
        {
          method: 'GET',
          path: '/api/auth/callback/resend?callbackUrl=%2Fen&token=abc&email=person%40example.com',
        },
        { routerKind: 'App Router', routePath: '/api/auth/[...nextauth]', routeType: 'route' }
      );

      const contextPayload = setContext.mock.calls[0][1] as { path: string };
      expect(contextPayload.path).not.toContain('person');
      expect(contextPayload.path).toContain('callbackUrl=%2Fen');
    });
  });

  describe('scrubOwleeEvent', () => {
    it('strips Authorization, Cookie, session headers, cookies, and user PII', () => {
      const event: ErrorEvent = {
        type: undefined,
        user: { email: 'person@example.com', ip_address: '198.51.100.10' },
        request: {
          url: 'https://glasshouse.greerso.com/api/admin?session_token=tok123&city=thompsons-station',
          cookies: { 'authjs.session-token': 'sess-abc' },
          headers: {
            Authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
            'Proxy-Authorization': 'Basic dXNlcjpwYXNz',
            Cookie: '__Secure-authjs.session-token=sess-abc; theme=light',
            'Set-Cookie': 'authjs.session-token=sess-xyz; HttpOnly',
            'X-Api-Key': 'api-secret-value',
            'X-Session-Token': 'session-secret-value',
            'X-CSRF-Token': 'csrf-secret-value',
            'Content-Type': 'application/json',
            'User-Agent': 'Mozilla/5.0',
            Referer: 'https://glasshouse.greerso.com/sign-in?token=magic-link-secret&locale=en',
          },
          query_string: 'token=secret-qs&page=2',
          data: {
            password: 'plain-password',
            nextAuthSecret: 'nextauth-secret',
            nested: {
              api_key: 'nested-key',
              safeField: 'visible',
            },
          },
        },
        extra: {
          sessionToken: 'extra-session-token',
          authHeader: 'Bearer raw-bearer-token',
          safeCount: 42,
        },
        contexts: {
          auth: {
            clientSecret: 'super-secret',
            provider: 'resend',
          },
        },
        tags: {
          api_key: 'tag-secret',
          route: '/api/meetings',
        },
        breadcrumbs: [
          {
            message: 'Request failed with Bearer leaked-token and authjs.session-token=leaked-sess',
            data: {
              authorization: 'Bearer crumb-secret',
              statusCode: 500,
            },
          },
        ],
        message: 'Auth failed for Basic dXNlcjpwYXNz',
        exception: {
          values: [
            {
              type: 'Error',
              value: 'Failed with __Secure-authjs.session-token=secret-cookie-val',
            },
          ],
        },
      };

      const scrubbed = scrubOwleeEvent(event);

      expect(scrubbed.user).toBeUndefined();
      expect(scrubbed.request?.cookies).toBeUndefined();
      expect(scrubbed.request?.headers).toEqual({
        'Content-Type': 'application/json',
        'User-Agent': 'Mozilla/5.0',
        Referer: 'https://glasshouse.greerso.com/sign-in?token=[Filtered]&locale=en',
      });
      expect(scrubbed.request?.url).not.toContain('tok123');
      expect(scrubbed.request?.url).toContain('city=thompsons-station');
      expect(scrubbed.request?.query_string).not.toContain('secret-qs');
      expect(scrubbed.request?.query_string).toContain('page=2');
      expect(scrubbed.request?.data).toEqual({
        password: '[Filtered]',
        nextAuthSecret: '[Filtered]',
        nested: {
          api_key: '[Filtered]',
          safeField: 'visible',
        },
      });
      expect(scrubbed.extra).toEqual({
        sessionToken: '[Filtered]',
        authHeader: 'Bearer [Filtered]',
        safeCount: 42,
      });
      expect(scrubbed.contexts?.auth).toEqual({
        clientSecret: '[Filtered]',
        provider: 'resend',
      });
      expect(scrubbed.tags).toEqual({
        api_key: '[Filtered]',
        route: '/api/meetings',
      });
      expect(scrubbed.breadcrumbs?.[0].message).not.toContain('leaked-token');
      expect(scrubbed.breadcrumbs?.[0].message).not.toContain('leaked-sess');
      expect(scrubbed.breadcrumbs?.[0].data).toEqual({
        authorization: '[Filtered]',
        statusCode: 500,
      });
      expect(scrubbed.message).toBe('Auth failed for Basic [Filtered]');
      expect(scrubbed.exception?.values?.[0].value).not.toContain('secret-cookie-val');
    });

    it('scrubs object and tuple forms of query_string and handles circular extra objects', () => {
      const cyclic: Record<string, unknown> = { secret: 'hide-me', ok: 'keep-me' };
      cyclic.self = cyclic;

      const tupleEvent: ErrorEvent = {
        type: undefined,
        request: {
          query_string: [
            ['access_token', 'tok-1'],
            ['city', 'thompsons-station'],
          ],
        },
        extra: { cyclic },
      };

      const scrubbedTuple = scrubOwleeEvent(tupleEvent);
      expect(scrubbedTuple.request?.query_string).toEqual([
        ['access_token', '[Filtered]'],
        ['city', 'thompsons-station'],
      ]);
      expect(scrubbedTuple.extra?.cyclic).toEqual({
        secret: '[Filtered]',
        ok: 'keep-me',
        self: '[Circular]',
      });

      const recordEvent: ErrorEvent = {
        type: undefined,
        request: {
          query_string: {
            apiKey: 'secret-key',
            tab: 'votes',
          },
        },
      };

      const scrubbedRecord = scrubOwleeEvent(recordEvent);
      expect(scrubbedRecord.request?.query_string).toEqual({
        apiKey: '[Filtered]',
        tab: 'votes',
      });
    });
  });
});
