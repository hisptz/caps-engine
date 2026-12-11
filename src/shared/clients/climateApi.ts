import axios from "axios";
import { env } from "@/shared/utils";

export const climateApiClient = axios.create({
  baseURL: env.GEOSERVICE_API_BASE_URL,
  // Open Geo Service's `caps` token (operator tier) when its authentication is on
  ...(env.GEOSERVICE_API_TOKEN
    ? { headers: { Authorization: `Bearer ${env.GEOSERVICE_API_TOKEN}` } }
    : {}),
});
