import rateLimit from "express-rate-limit";

export const inspectRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: {
    ok: false,
    code: "RATE_LIMITED",
    message: "Too many URL inspections. Please wait a minute and try again.",
    retryAfterSeconds: 60,
  },
});

export const downloadRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 15,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: {
    ok: false,
    code: "RATE_LIMITED",
    message: "Too many download requests. Please wait a moment and try again.",
    retryAfterSeconds: 60,
  },
});
