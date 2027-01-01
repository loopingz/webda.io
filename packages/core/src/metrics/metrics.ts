import { CustomConstructor } from "@webda/utils";
import {
  Counter,
  CounterConfiguration,
  Gauge,
  GaugeConfiguration,
  Histogram,
  HistogramConfiguration,
  register
} from "prom-client";
import { useParameters } from "../application/hooks.js";

/**
 * Generic type for metric
 */
export type MetricConfiguration<T = Counter | Gauge | Histogram, K extends string = string> = T extends Counter
  ? CounterConfiguration<K>
  : T extends Gauge
    ? GaugeConfiguration<K>
    : HistogramConfiguration<K>;

/**
 * Export a Registry type alias
 */
//export type Registry = Store;

/**
 * Get a metric object
 *
 * Use the Service.getMetric method if possible
 *
 * This is map from prometheus 3 types of metrics
 * Our hope is that we can adapt them to export to other
 * metrics system if needed
 *
 * @param type - the type to look up
 * @param configuration - the configuration
 * @returns the result
 */
export function useMetric<T = Gauge | Counter | Histogram>(
  type: CustomConstructor<T, [MetricConfiguration<T>]>,
  configuration: MetricConfiguration<T>
): T {
  const metrics = useParameters()?.metrics;
  if (metrics === false) {
    // Return a mock
    const mock: any = {
      inc: () => {},
      reset: () => {},
      labels: () => mock,
      remove: () => {},
      observe: () => {},
      startTimer: () => {
        return () => 0;
      },
      zero: () => {},
      dec: () => {},
      setToCurrentTime: () => {},
      set: () => {}
    };
    return mock;
  }
  const name = `${metrics!.prefix}webda_${configuration.name}`;
  const labelNames = [...(configuration.labelNames || []), ...Object.keys(metrics!.labels!)];
  // Will probably need to override with a staticLabels property
  return (
    <T>register.getSingleMetric(name) ||
    new type({
      ...configuration,
      ...metrics!.config![configuration.name],
      name,
      labelNames
    })
  );
}

export { Counter, Gauge, Histogram };
