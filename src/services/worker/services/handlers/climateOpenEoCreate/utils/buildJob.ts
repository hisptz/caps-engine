import type { OpenEoJobCreateBody } from "@/shared/clients/openeo.ts";
import type { OrgUnitFeatureCollection } from "@/services/worker/utils/orgUnitsGeoJSON.ts";
import {
  openEoPeriodTypeFromConfig,
  temporalExtentFromPeriod,
} from "@/services/worker/utils/period.ts";
import {
  dekadAlignedExtent,
  dekadMethodFor,
  exclusiveEnd,
  type TemporalAggregation,
  type TimeReducer,
} from "@/services/worker/utils/temporalAggregation.ts";
import type { ClimateOpenEoConfig } from "../../climateOpenEo/schemas/config.ts";

const AGGREGATE_TO_DHIS2_ORG_UNITS = "aggregate_to_dhis2_json";

type ProcessNode = { process_id: string; arguments: Record<string, unknown>; result?: boolean };

function temporalNodes(
  temporal: TemporalAggregation,
  reducer: TimeReducer,
  extent: [string, string]
): { nodes: Record<string, ProcessNode>; output: string; loadExtent: [string, string] } {
  if (temporal.kind === "none") {
    return { nodes: {}, output: "load", loadExtent: extent };
  }
  if (temporal.kind === "period") {
    return {
      nodes: {
        temporal: {
          process_id: "aggregate_temporal_period",
          arguments: {
            data: { from_node: "load" },
            period: temporal.period,
            reducer: {
              process_graph: {
                reduce: {
                  process_id: reducer,
                  arguments: { data: { from_parameter: "data" } },
                  result: true,
                },
              },
            },
          },
        },
      },
      output: "temporal",
      loadExtent: extent,
    };
  }
  const loadExtent = dekadAlignedExtent(extent);
  const nodes: Record<string, ProcessNode> = {
    temporal: {
      process_id: "aggregate_dekads",
      arguments: {
        data: { from_node: "load" },
        period: temporal.period,
        method: dekadMethodFor(reducer),
      },
    },
  };
  if (loadExtent[0] === extent[0] && loadExtent[1] === extent[1]) {
    return { nodes, output: "temporal", loadExtent };
  }
  nodes.trim = {
    process_id: "filter_temporal",
    arguments: { data: { from_node: "temporal" }, extent: exclusiveEnd(extent) },
  };
  return { nodes, output: "trim", loadExtent };
}

/**
 * With `exportId`, runs geoservice's `aggregate_to_dhis2_json` workflow, whose named export owns the
 * data element mapping. With `variable.dataElement`, spells out the same three steps so
 * `save_result` can take the ad-hoc DHIS2JSON options (the workflow only accepts `export`).
 * That spelled-out graph also adds the time step `temporal` calls for, reducing with
 * `timeReducer` (mean when the dataset does not say).
 */
export function buildOpenEoJobBody({
  config,
  geometries,
  temporalExtent,
  title,
  temporal = { kind: "none" },
  timeReducer,
}: {
  config: ClimateOpenEoConfig;
  geometries: OrgUnitFeatureCollection;
  temporalExtent?: [string, string];
  title?: string;
  temporal?: TemporalAggregation;
  timeReducer?: TimeReducer | null;
}): OpenEoJobCreateBody {
  const temporal_extent = temporalExtent ?? temporalExtentFromPeriod(config.period);
  const time = temporalNodes(temporal, timeReducer ?? "mean", temporal_extent);

  const process_graph =
    config.exportId !== undefined
      ? {
          agg: {
            process_id: AGGREGATE_TO_DHIS2_ORG_UNITS,
            arguments: {
              dataset_id: config.datasetId,
              temporal_extent,
              geometries,
              export: config.exportId,
              method: config.aggregation.method,
            },
            result: true,
          },
        }
      : {
          load: {
            process_id: "load_collection",
            arguments: { id: config.datasetId, temporal_extent: time.loadExtent },
          },
          ...time.nodes,
          zonal: {
            process_id: "aggregate_spatial_weighted",
            arguments: {
              data: { from_node: time.output },
              geometries,
              reducer: config.aggregation.method,
            },
          },
          save: {
            process_id: "save_result",
            arguments: {
              data: { from_node: "zonal" },
              format: "DHIS2JSON",
              options: {
                data_element_id: config.variable!.dataElement,
                org_unit_field: "feature_id",
                period_type: openEoPeriodTypeFromConfig(config.period.periodType),
              },
            },
            result: true,
          },
        };

  return {
    process: { process_graph },
    ...(title ? { title } : {}),
  };
}
