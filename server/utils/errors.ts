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
  }
}

export function isAppError(err: unknown): err is AppError {
  return err instanceof AppError;
}
