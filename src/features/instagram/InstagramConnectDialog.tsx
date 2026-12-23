import React, { useState } from "react";
import { ExternalLink, KeyRound, Loader2 } from "lucide-react";
import type { InstagramAuthStatus } from "@shared/types";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Separator } from "@/components/ui/separator";
import {
  ApiClientError,
  connectInstagramWithToken,
  startInstagramOAuth,
} from "@/services/api";
import { toast } from "sonner";

interface InstagramConnectDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  authStatus: InstagramAuthStatus | null;
  onConnected: (auth: InstagramAuthStatus) => void;
}

export function InstagramConnectDialog({
  open,
  onOpenChange,
  authStatus,
  onConnected,
}: InstagramConnectDialogProps) {
  const [tokenInput, setTokenInput] = useState("");
  const [isStartingOAuth, setIsStartingOAuth] = useState(false);
  const [isVerifyingToken, setIsVerifyingToken] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const missingConfig = authStatus?.missingConfig ?? ["INSTAGRAM_APP_ID", "INSTAGRAM_APP_SECRET"];
  const oauthReady = Boolean(authStatus?.oauthConfigured);

  const handleOAuthConnect = async () => {
    setErrorMessage(null);
    setIsStartingOAuth(true);
    try {
      const authorizeUrl = await startInstagramOAuth();
      window.location.assign(authorizeUrl);
    } catch (err) {
      setErrorMessage(
        err instanceof ApiClientError
          ? err.message
          : "Could not start Instagram OAuth sign-in."
      );
      setIsStartingOAuth(false);
    }
  };

  const handleTokenSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage(null);
    if (!tokenInput.trim()) {
      setErrorMessage("Please enter an Instagram User Access Token.");
      return;
    }

    setIsVerifyingToken(true);
    try {
      const updated = await connectInstagramWithToken(tokenInput);
      onConnected(updated);
      setTokenInput("");
      onOpenChange(false);
      toast.success(`Connected Instagram account @${updated.account?.username}.`);
    } catch (err) {
      setErrorMessage(
        err instanceof ApiClientError
          ? err.message
          : "Could not verify the Instagram access token."
      );
    } finally {
      setIsVerifyingToken(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[88dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Connect Instagram Professional account</DialogTitle>
          <DialogDescription>
            Optional Instagram-only connection. Meta retired personal account APIs in Dec 2024; official API access supports Instagram Business and Creator accounts for their own media.
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-4">
          {errorMessage ? (
            <Alert variant="destructive">
              <AlertTitle>Connection issue</AlertTitle>
              <AlertDescription>{errorMessage}</AlertDescription>
            </Alert>
          ) : null}

          <div className="flex flex-col gap-2.5 rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--surface)] p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-medium text-[var(--foreground)]">
                OAuth 2.0 (Instagram Login)
              </h3>
              <Badge variant={oauthReady ? "success" : "warning"}>
                {oauthReady ? "OAuth configured" : "OAuth credentials missing"}
              </Badge>
            </div>

            {oauthReady ? (
              <p className="text-xs text-[var(--muted-foreground)]">
                Redirects to Meta&apos;s official login screen with scope{" "}
                <span className="font-mono-data">
                  {(authStatus?.requiredScopes ?? ["instagram_business_basic"]).join(", ")}
                </span>{" "}
                and callback{" "}
                <span className="font-mono-data">{authStatus?.redirectUri}</span>.
              </p>
            ) : (
              <div className="flex flex-col gap-1 text-xs text-[var(--muted-foreground)]">
                <p>
                  Server OAuth cannot start until these environment variables are set in{" "}
                  <span className="font-mono-data">.env</span>:
                </p>
                <p className="font-mono-data text-[var(--foreground)]">
                  {missingConfig.join(", ")}
                </p>
                <p>
                  Required Meta App scope:{" "}
                  <span className="font-mono-data">
                    {(authStatus?.requiredScopes ?? ["instagram_business_basic"]).join(", ")}
                  </span>{" "}
                  | Redirect URI:{" "}
                  <span className="font-mono-data">
                    {authStatus?.redirectUri || "http://localhost:5173/api/auth/instagram/callback"}
                  </span>
                </p>
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2 pt-1">
              <Button
                type="button"
                disabled={isStartingOAuth}
                variant={oauthReady ? "default" : "outline"}
                onClick={handleOAuthConnect}
              >
                {isStartingOAuth ? (
                  <>
                    <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                    <span>Starting OAuth...</span>
                  </>
                ) : (
                  <span>Continue with Instagram OAuth</span>
                )}
              </Button>

              <a
                href="https://developers.facebook.com/docs/instagram-platform/instagram-api-with-instagram-login"
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex min-h-10 items-center gap-1 px-2 text-xs font-medium text-[var(--muted-foreground)] underline underline-offset-4 hover:text-[var(--foreground)]"
              >
                <span>Meta OAuth setup docs</span>
                <ExternalLink className="size-3" aria-hidden="true" />
              </a>
            </div>
          </div>

          <Separator />

          <form onSubmit={handleTokenSubmit} className="flex flex-col gap-3">
            <div className="flex flex-col gap-1">
              <label
                htmlFor="ig-access-token"
                className="flex items-center gap-1.5 text-sm font-medium text-[var(--foreground)]"
              >
                <KeyRound className="size-4 text-[var(--muted-foreground)]" aria-hidden="true" />
                <span>Professional User Access Token</span>
              </label>
              <p className="text-xs text-[var(--muted-foreground)]">
                Paste a token generated from your Meta Developer App (with instagram_business_basic scope). Verified live against graph.instagram.com and encrypted on the server.
              </p>
            </div>

            <input
              id="ig-access-token"
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={tokenInput}
              onChange={(e) => setTokenInput(e.target.value)}
              placeholder="IGAA..."
              className="min-h-11 w-full rounded-[var(--radius-sm)] border border-[var(--control-border)] bg-[var(--background)] px-3 text-sm text-[var(--foreground)] placeholder:text-[var(--muted-foreground)]"
            />

            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                onClick={() => onOpenChange(false)}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={isVerifyingToken}>
                {isVerifyingToken ? (
                  <>
                    <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                    <span>Verifying...</span>
                  </>
                ) : (
                  <span>Verify and Connect</span>
                )}
              </Button>
            </div>
          </form>
        </div>
      </DialogContent>
    </Dialog>
  );
}
