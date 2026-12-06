import { createServerClient } from '@supabase/ssr';
import { NextResponse, type NextRequest } from 'next/server';

function copyCookies(source: NextResponse, target: NextResponse) {
  source.cookies.getAll().forEach(({ name, value, ...options }) => {
    target.cookies.set(name, value, options);
  });
  return target;
}

function isInvalidSessionError(error: { code?: string; status?: number; message?: string }) {
  return (
    error.code === 'refresh_token_not_found' ||
    error.status === 400 ||
    error.status === 401 ||
    error.message?.includes('Refresh Token') === true
  );
}

export async function proxy(request: NextRequest) {
  let supabaseResponse = NextResponse.next({ request });

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) => {
            request.cookies.set(name, value);
          });
          supabaseResponse = NextResponse.next({ request });
          cookiesToSet.forEach(({ name, value, options }) => {
            supabaseResponse.cookies.set(name, value, options);
          });
        },
      },
    }
  );

  let user = null;
  let authFailed = false;

  try {
    const { data, error } = await supabase.auth.getUser();
    user = data.user;

    if (error) {
      authFailed = true;
      if (isInvalidSessionError(error)) {
        // Clear stale Supabase auth cookies so the browser stops retrying an invalid refresh token
        request.cookies.getAll().forEach(({ name }) => {
          if (name.startsWith('sb-')) {
            supabaseResponse.cookies.delete(name);
          }
        });
      }
    }
  } catch (err) {
    console.error('Supabase auth check failed in proxy:', err);
    authFailed = true;
  }

  const isLoginPage = request.nextUrl.pathname.startsWith('/login');

  if ((!user || authFailed) && !isLoginPage) {
    const loginUrl = new URL('/login', request.url);
    const nextPath = `${request.nextUrl.pathname}${request.nextUrl.search}`;
    if (nextPath && nextPath !== '/') {
      loginUrl.searchParams.set('next', nextPath);
    }
    return copyCookies(supabaseResponse, NextResponse.redirect(loginUrl));
  }

  if (user && isLoginPage) {
    const homeUrl = new URL('/', request.url);
    return copyCookies(supabaseResponse, NextResponse.redirect(homeUrl));
  }

  return supabaseResponse;
}

export const config = {
  matcher: [
    '/((?!api|_next/static|_next/image|favicon.ico|robots.txt|sitemap.xml|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)',
  ],
};
