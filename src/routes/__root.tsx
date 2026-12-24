import { AuthProvider } from '@/hooks/useAuth';
import { CartProvider } from '@/hooks/useCart';
import { createRootRoute, HeadContent, Outlet, Scripts } from '@tanstack/react-router';
import { Toaster } from '@/components/ui/toaster';
import styles from '@/styles.css?url';
import { useEffect } from 'react';
import { useTheme } from '@/hooks/useTheme';
import type { Profile } from '@/types/auth';
import type { User } from '@supabase/supabase-js';

export interface RootRouteContext {
  auth: {
    authReady: boolean;
    user: User | null;
    profile: Profile | null;
    isAdmin: boolean;
  };
}

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: 'utf-8' },
      { name: 'viewport', content: 'width=device-width, initial-scale=1, maximum-scale=5' },
      { title: 'Saturno Embalagens' },
    ],
    links: [
      { rel: 'icon', type: 'image/png', href: '/favicon.png' },
      { rel: 'apple-touch-icon', href: '/favicon.png' },
      { rel: 'preconnect', href: 'https://fonts.googleapis.com' },
      { rel: 'preconnect', href: 'https://fonts.gstatic.com', crossOrigin: 'anonymous' },
      {
        rel: 'stylesheet',
        href: 'https://fonts.googleapis.com/css2?family=Inter:ital,opsz,wght@0,14..32,100..900;1,14..32,100..900&display=swap',
      },
      { rel: 'stylesheet', href: styles },
    ],
  }),
  component: RootLayout,
});

function RootLayout() {
  const { theme, mounted } = useTheme();

  useEffect(() => {
    if (mounted) {
      document.documentElement.setAttribute('data-theme', theme);
    }
  }, [theme, mounted]);

  return (
    <html lang="pt-BR" data-theme={mounted ? theme : 'dark'}>
      <head>
        <HeadContent />
      </head>
      <body>
        {/* On the client these providers already wrap RouterProvider in client.tsx. */}
        {import.meta.env.SSR ? (
          <AuthProvider><CartProvider><Outlet /></CartProvider></AuthProvider>
        ) : <Outlet />}
        <Toaster />
        <Scripts />
      </body>
    </html>
  );
}
