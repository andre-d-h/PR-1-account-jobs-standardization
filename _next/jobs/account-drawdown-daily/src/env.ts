import { envGet } from "@castello/safe-deno";
import { ErrorCode } from "@castello/utils";

export interface Env {
  DATABASE_URL: string;
  GOOGLE_CLOUD_PROJECT: string;
}

export function loadEnv(): Env {
  const required = (name: string): string => {
    const opt = envGet(name);
    const val = opt.some ? opt.value.trim() : "";
    if (!opt.some || val === "") {
      throw new Error(
        `${ErrorCode.INTERNAL_ERROR}: Missing required environment variable: ${name}`,
      );
    }
    return val;
  };

  return {
    DATABASE_URL: required("DATABASE_URL"),
    GOOGLE_CLOUD_PROJECT: required("GOOGLE_CLOUD_PROJECT"),
  };
}
