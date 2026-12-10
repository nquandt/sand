import { LogIn } from "lucide-react";
import { Button } from "./ui/button.tsx";

export function SignInFailed({ message, title = "The sign-in failed.", retryLabel = "Sign in again", onRetry }: { message: string; title?: string; retryLabel?: string; onRetry?: () => void }) {
  const retry = () => {
    if (onRetry) {
      onRetry();
      return;
    }
    try {
      localStorage.removeItem("sand.web.sign");
      localStorage.removeItem("sand.web.pkce");
    } catch {
      // No storage: nothing to clear.
    }
    location.assign(location.pathname);
  };

  return (
    <div className="flex min-h-dvh items-center justify-center p-4">
      <div className="max-w-md space-y-3" role="alert">
        <p className="text-[14px] font-medium">{title}</p>
        <p className="break-words rounded-md border border-border bg-muted p-2.5 font-mono text-xs text-danger">{message}</p>
        <div className="flex justify-end">
          <Button size="lg" variant="default" className="min-h-10" onClick={retry}><LogIn />{retryLabel}</Button>
        </div>
      </div>
    </div>
  );
}
