import { version } from "../../../../../package.json";
import type { components as chap } from "~types/chap";
import type { components as dhis } from "~types/dhis";
import type { components as climateApi } from "~types/climateApi";
import { chapClient } from "@/shared/clients/chap.ts";
import { logger } from "@/shared/utils";
import { dhis2RestClient } from "@/shared/clients/dhis.ts";
import { pick } from "lodash-es";
import { climateApiClient } from "@/shared/clients/climateApi.ts";
import { describeError } from "@/shared/utils/error.ts";

type ChapSystemInfoResponse = chap["schemas"]["SystemInfoResponse"];
type DHIS2SystemInfoResponse = dhis["schemas"]["Dhis2Info"];
type ClimateSystemInfoResponse = climateApi["schemas"]["AppInfo"];

const CHAP_INFO_FIELDS = [
  "chap_core_version",
  "python_version",
  "revision",
  "server_date",
  "server_time_zone_id",
  "auth_required",
] as const;
const DHIS2_INFO_FIELDS = [
  "version",
  "contextPath",
  "systemName",
  "serverDate",
  "revision",
] as const;
const CLIMATE_API_INFO_FIELDS = [
  "app_version",
  "python_version",
  "uvicorn_version",
  "read_only",
] as const;

interface BaseSystemInfoResponse {
  connected: boolean;
}

interface ConnectedSystemInfoResponse<SystemInfoType> extends BaseSystemInfoResponse {
  connected: true;
  info: SystemInfoType;
}

interface DisconnectedSystemInfoResponse extends BaseSystemInfoResponse {
  connected: false;
  error: string;
}

type SystemInfoResponse<SystemInfoType> =
  | ConnectedSystemInfoResponse<SystemInfoType>
  | DisconnectedSystemInfoResponse;

function handleError(system: string, error: unknown): DisconnectedSystemInfoResponse {
  const message = describeError(error);
  logger.info(`Failed to fetch ${system} system info: ${message}`);
  return { connected: false, error: message };
}

export async function getCHAPSystemInfo(): Promise<
  SystemInfoResponse<Partial<ChapSystemInfoResponse>>
> {
  try {
    const response = await chapClient.get<ChapSystemInfoResponse>(`system/info`);
    if (response.status === 200) {
      return {
        connected: true,
        info: pick(response.data, CHAP_INFO_FIELDS),
      };
    } else {
      return {
        connected: false,
        error: response.statusText,
      };
    }
  } catch (error) {
    return handleError("CHAP", error);
  }
}

export async function getDHIS2SystemInfo(): Promise<
  SystemInfoResponse<Partial<DHIS2SystemInfoResponse>>
> {
  try {
    const response = await dhis2RestClient.get<DHIS2SystemInfoResponse>(`system/info`);
    return {
      connected: true,
      info: pick(response.data, DHIS2_INFO_FIELDS),
    };
  } catch (error) {
    return handleError("DHIS2", error);
  }
}

export async function getClimateApiSystemInfo(): Promise<
  SystemInfoResponse<Partial<ClimateSystemInfoResponse>>
> {
  try {
    const response = await climateApiClient.get<ClimateSystemInfoResponse>(`info`);
    return {
      connected: true,
      info: pick(response.data, CLIMATE_API_INFO_FIELDS),
    };
  } catch (error) {
    return handleError("Climate API", error);
  }
}

export async function getSystemInfo() {
  const [chapInfo, dhis2Info, climateApiInfo] = await Promise.all([
    getCHAPSystemInfo(),
    getDHIS2SystemInfo(),
    getClimateApiSystemInfo(),
  ]);
  return {
    caps: {
      version,
      chap: chapInfo,
      dhis: dhis2Info,
      climateApi: climateApiInfo,
    },
  };
}
