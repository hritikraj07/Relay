import type {
  ApiErrorCode,
  InspectionCapabilityStatus,
  InstagramAuthStatus,
  InstagramUiState,
  ProviderCapability,
  ResolvedMediaReference,
} from "../../shared/types.js";

export type ErrorCode = ApiErrorCode;

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly statusCode: number;
  readonly provider?: ProviderCapability;
  readonly instagramState?: InstagramUiState;
  readonly instagramAuth?: InstagramAuthStatus;
  readonly resolution?: ResolvedMediaReference;
  readonly capabilityStatus?: InspectionCapabilityStatus;
  readonly stage?: string;
  readonly diagnosticDetail?: string;
  readonly retryAfterSeconds?: number;
  readonly retryAt?: string;

  constructor(
    code: ErrorCode,
    message: string,
    statusCode = 400,
    provider?: ProviderCapability,
    options?: {
      instagramState?: InstagramUiState;
      instagramAuth?: InstagramAuthStatus;
      resolution?: ResolvedMediaReference;
      capabilityStatus?: InspectionCapabilityStatus;
      stage?: string;
      diagnosticDetail?: string;
      retryAfterSeconds?: number;
      retryAt?: string;
    }
  ) {
    super(message);
    this.name = "AppError";
    this.code = code;
    this.statusCode = statusCode;
    this.provider = provider;
    this.instagramState = options?.instagramState;
    this.instagramAuth = options?.instagramAuth;
    this.resolution = options?.resolution;
    this.capabilityStatus = options?.capabilityStatus;
    this.stage = options?.stage;
    this.diagnosticDetail = options?.diagnosticDetail;
    this.retryAfterSeconds = options?.retryAfterSeconds;
    this.retryAt = options?.retryAt;
  }
}

export function isAppError(err: unknown): err is AppError {
  return err instanceof AppError;
}
