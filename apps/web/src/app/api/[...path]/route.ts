import type { ApiErrorEnvelope } from '@alias/contracts';
import type { NextRequest } from 'next/server';
import { buildUpstreamHeaders } from '@/lib/proxy-headers';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const NULL_BODY_STATUSES = new Set([204, 205, 304]);

/** Each problem is logged once per process: enough to see it, without flooding the log. */
const loggedOnce = new Set<string>();
function logOnce(key: string, message: string): void {
  if (loggedOnce.has(key)) return;
  loggedOnce.add(key);
  console.error(message);
}

/** A fixed answer: it never names or echoes the secret. */
function misconfiguredResponse(): Response {
  const body: ApiErrorEnvelope = {
    error: {
      code: 'PROXY_MISCONFIGURED',
      message: 'The service is temporarily unavailable. Please try again later.',
      requestId: crypto.randomUUID(),
    },
  };
  return Response.json(body, { status: 500 });
}

function getApiInternalUrl(): string {
  return (process.env.API_INTERNAL_URL ?? 'http://127.0.0.1:4000').replace(/\/+$/, '');
}

async function proxyRequest(
  request: NextRequest,
  context: { params: Promise<{ path: string[] }> },
): Promise<Response> {
  const { path } = await context.params;
  const targetPath = path.map((segment) => encodeURIComponent(segment)).join('/');
  const incomingUrl = new URL(request.url);
  const upstreamUrl = `${getApiInternalUrl()}/api/${targetPath}${incomingUrl.search}`;

  const production = process.env.NODE_ENV === 'production';
  const upstream = buildUpstreamHeaders(request.headers, {
    proxySecret: process.env.API_PROXY_SECRET,
    production,
  });
  if (!upstream.ok) {
    logOnce(
      'proxy-secret-missing',
      'API proxy refused a request: API_PROXY_SECRET is missing or shorter than 32 characters. Set the same value as on the API.',
    );
    return misconfiguredResponse();
  }
  if (upstream.clientIpMissing && production) {
    logOnce(
      'client-ip-missing',
      'API proxy found no client IP in x-real-ip or x-forwarded-for; forwarding without x-alias-client-ip.',
    );
  }
  const headers = upstream.headers;

  const method = request.method.toUpperCase();
  const hasBody = method !== 'GET' && method !== 'HEAD';
  const body = hasBody ? await request.arrayBuffer() : undefined;

  const upstreamResponse = await fetch(upstreamUrl, {
    method,
    headers,
    body,
    redirect: 'manual',
    cache: 'no-store',
  });

  const responseHeaders = new Headers();
  upstreamResponse.headers.forEach((value, key) => {
    const lowerKey = key.toLowerCase();
    if (
      lowerKey === 'set-cookie' ||
      lowerKey === 'transfer-encoding' ||
      lowerKey === 'content-encoding' ||
      lowerKey === 'content-length' ||
      lowerKey === 'connection'
    ) {
      return;
    }
    responseHeaders.set(key, value);
  });

  const setCookies = upstreamResponse.headers.getSetCookie();
  for (const cookie of setCookies) {
    responseHeaders.append('set-cookie', cookie);
  }

  if (NULL_BODY_STATUSES.has(upstreamResponse.status)) {
    return new Response(null, {
      status: upstreamResponse.status,
      headers: responseHeaders,
    });
  }

  const responseBody = await upstreamResponse.arrayBuffer();
  return new Response(responseBody, {
    status: upstreamResponse.status,
    headers: responseHeaders,
  });
}

export async function GET(request: NextRequest, context: { params: Promise<{ path: string[] }> }) {
  return proxyRequest(request, context);
}

export async function POST(request: NextRequest, context: { params: Promise<{ path: string[] }> }) {
  return proxyRequest(request, context);
}

export async function PUT(request: NextRequest, context: { params: Promise<{ path: string[] }> }) {
  return proxyRequest(request, context);
}

export async function PATCH(
  request: NextRequest,
  context: { params: Promise<{ path: string[] }> },
) {
  return proxyRequest(request, context);
}

export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ path: string[] }> },
) {
  return proxyRequest(request, context);
}

export async function OPTIONS(
  request: NextRequest,
  context: { params: Promise<{ path: string[] }> },
) {
  return proxyRequest(request, context);
}

export async function HEAD(request: NextRequest, context: { params: Promise<{ path: string[] }> }) {
  return proxyRequest(request, context);
}
