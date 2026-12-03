import { Switch, Route, useLocation } from "wouter";
import { queryClient } from "./lib/queryClient";
import { QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useAuth } from "@/hooks/useAuth";
import { useEffect, useState } from "react";
import ErrorBoundary from "@/components/ErrorBoundary";
import "./debug"; // Import debug config to check API configuration
import Landing from "@/pages/landing";
import Login from "@/pages/login";
import Register from "@/pages/register";
import VerifyEmail from "@/pages/verify-email";
import CheckEmail from "@/pages/check-email";
import LandlordDashboard from "@/pages/dashboard/landlord";
import TenantDashboard from "@/pages/dashboard/tenant";
import CaretakerDashboard from "@/pages/dashboard/caretaker";
import AuthCallback from "@/pages/auth-callback";
import AcceptInvitation from "@/pages/accept-invitation";
import ForgotPassword from "@/pages/forgot-password";
import ResetPassword from "@/pages/reset-password";
import SelectRole from "@/pages/select-role";
import PrivacyPolicy from "@/pages/privacy-policy";
import TermsOfService from "@/pages/terms-of-service";
import AccountDeletion from "@/pages/account-deletion";
import SubscriptionPage from "@/pages/subscription";
import NotFound from "@/pages/not-found";
import { SubscriptionProvider } from "@/hooks/useSubscription";
import { supabase } from "@/lib/supabase";
import { setAuthorityContext } from "@/lib/queryClient";

function AuthLoadingFailure() {
  const [signingOut, setSigningOut] = useState(false);

  const signOut = async () => {
    setSigningOut(true);
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 3000);
    try {
      // Clear a legacy server cookie as well as this origin's Supabase session.
      await fetch('/api/auth?action=logout', {
        method: 'POST', credentials: 'same-origin', signal: controller.signal,
      });
    } catch {
      // Local sign-out must still be available when the API is unreachable.
    } finally {
      window.clearTimeout(timeout);
    }
    try {
      await supabase.auth.signOut({ scope: 'local' });
    } catch {
      // Remove this origin's local session even if the Auth service is unavailable.
    }
    for (const storage of [window.sessionStorage, window.localStorage]) {
      for (const key of Object.keys(storage)) {
        if (/^sb-.*-auth-token$/.test(key)) storage.removeItem(key);
      }
    }
    setAuthorityContext(null);
    queryClient.clear();
    window.location.replace('/login');
  };

  return (
    <div className="min-h-screen flex items-center justify-center p-4">
      <div role="alert" className="w-full max-w-md rounded-lg border bg-background p-6 text-center shadow-sm">
        <h1 className="text-xl font-semibold">Account access could not be verified</h1>
        <p className="mt-3 text-sm text-muted-foreground">
          Sign out and sign in with the intended account. If access is still unavailable,
          ask the landlord to check your assignment.
        </p>
        <div className="mt-5 flex justify-center gap-3">
          <button className="rounded-md border px-4 py-2 text-sm" onClick={() => window.location.reload()}>
            Retry
          </button>
          <button className="rounded-md bg-primary px-4 py-2 text-sm text-primary-foreground"
            onClick={signOut} disabled={signingOut}>
            {signingOut ? 'Signing out...' : 'Sign out'}
          </button>
        </div>
      </div>
    </div>
  );
}

const PUBLIC_ROUTES = new Set([
  '/home',
  '/register',
  '/verify-email',
  '/check-email',
  '/accept-invitation',
  '/forgot-password',
  '/reset-password',
  '/auth-callback',
  '/privacy-policy',
  '/terms-of-service',
  '/account-deletion',
]);

function Router() {
  const { isAuthenticated, isLoading, user, error } = useAuth();
  const [location, setLocation] = useLocation();
  const [authWaitExpired, setAuthWaitExpired] = useState(false);

  useEffect(() => {
    if (location !== '/dashboard' || user || !isLoading) {
      setAuthWaitExpired(false);
      return;
    }
    const timer = window.setTimeout(() => setAuthWaitExpired(true), 8000);
    return () => window.clearTimeout(timer);
  }, [location, user, isLoading]);

  // Redirect logic for proper URL handling
  useEffect(() => {
    console.log('[Router] Auth state:', JSON.stringify({ isAuthenticated, isLoading, location, userRole: user?.role, userRoleType: typeof user?.role, hasUser: !!user }));

    if (!isLoading) {
      if (isAuthenticated) {
        // If user has no role, redirect to role selection
        if (user && !user.role && location === '/dashboard') {
          console.log('[Router] User has no role, redirecting to /select-role. Role value:', user.role);
          setLocation('/select-role');
          return;
        }

        // The root route is the sign-in page for returning users.
        if (location === "/" || location === "/login") {
          console.log('[Router] Authenticated user on public page, redirecting to /dashboard');
          setLocation("/dashboard");
        }
      } else {
        // If not authenticated and trying to access protected routes, redirect to login
        if (location === "/dashboard" || location === "/select-role") {
          console.log('[Router] Unauthenticated user on protected page, redirecting to /login');
          setLocation("/login");
        }
      }
    }
  }, [isAuthenticated, isLoading, location, setLocation, user]);

  if (isLoading && !PUBLIC_ROUTES.has(location)) {
    if (authWaitExpired) return <AuthLoadingFailure />;
    return (
      <div className="min-h-screen flex items-center justify-center">
        <div className="animate-spin rounded-full h-32 w-32 border-b-2 border-primary"></div>
      </div>
    );
  }

  return (
    <Switch>
      <Route path="/" component={Login} />
      <Route path="/login" component={Login} />
      <Route path="/home" component={Landing} />
      <Route path="/register" component={Register} />
      <Route path="/verify-email" component={VerifyEmail} />
      <Route path="/check-email" component={CheckEmail} />
      <Route path="/accept-invitation" component={AcceptInvitation} />
      <Route path="/forgot-password" component={ForgotPassword} />
      <Route path="/reset-password" component={ResetPassword} />
      <Route path="/auth-callback" component={AuthCallback} />
      <Route path="/privacy-policy" component={PrivacyPolicy} />
      <Route path="/terms-of-service" component={TermsOfService} />
      <Route path="/account-deletion" component={AccountDeletion} />
      <Route path="/subscription" component={SubscriptionPage} />
      <Route path="/select-role">
        <SelectRole user={user} authLoading={isLoading} authError={error} />
      </Route>
      <Route path="/dashboard" component={() => {
        if (!isAuthenticated) {
          return <Login />;
        }
        // If user has no role, redirect to role selection
        if (!user?.role) {
          return <SelectRole user={user} authLoading={isLoading} authError={error} />;
        }
        // Route to appropriate dashboard based on user role
        if (user?.role === 'tenant') {
          return <TenantDashboard />;
        }
        if (user?.role === 'caretaker') {
          return <CaretakerDashboard />;
        }
        return <LandlordDashboard />;
      }} />
      <Route component={NotFound} />
    </Switch>
  );
}

function App() {
  return (
    <ErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <SubscriptionProvider>
          <TooltipProvider>
            <Toaster />
            <Router />
          </TooltipProvider>
        </SubscriptionProvider>
      </QueryClientProvider>
    </ErrorBoundary>
  );
}

export default App;
