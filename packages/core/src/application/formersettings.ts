import { useLog } from "../loggers/hooks.js";

/**
 * Settings of Webda 3 that nothing reads anymore, with what replaces them
 *
 * `store` are the parameters of a service that stores models, the others are paths of the configuration.
 */
export const FORMER_SETTINGS = {
  store: {
    model: "`models`, the list of the identifiers of the models",
    additionalModels: "`models`, the list of the identifiers of the models",
    defaultModel: "`models`, the list of the identifiers of the models",
    modelAliases: "the @WebdaAlias tag of the model for its former identifiers",
    forceModel: "`strict` to refuse the other models, or the @WebdaAlias tag of the model for its former identifiers"
  },
  imports: "`$import`",
  "parameters.defaultStore": "`models` of that store, or name it `Registry`: it stores the models that no store lists",
  "application.defaultStore": "`models` of that store, or name it `Registry`: it stores the models that no store lists",
  "parameters.configurationService": "`application.configurationService`"
} as const;

/**
 * Warn once about the settings of Webda 3 of a configuration: they have no effect
 * @param configuration - the configuration of the application
 * @param configuration.services - its services
 * @param isFormerStoreSetting - whether a service stores models and does not declare this parameter itself
 */
export function warnFormerSettings(
  configuration: { services?: Record<string, any>; [key: string]: any },
  isFormerStoreSetting: (service: string, key: string) => boolean
): void {
  const found: string[] = [];
  for (const [name, service] of Object.entries(configuration.services ?? {})) {
    for (const [key, replacement] of Object.entries(FORMER_SETTINGS.store)) {
      if (service?.[key] !== undefined && isFormerStoreSetting(name, key)) {
        found.push(`services.${name}.${key}: use ${replacement}`);
      }
    }
  }
  if (configuration.imports !== undefined) {
    found.push(`imports: use ${FORMER_SETTINGS.imports}`);
  }
  for (const section of ["parameters", "application"] as const) {
    if (configuration[section]?.defaultStore !== undefined) {
      found.push(`${section}.defaultStore: use ${FORMER_SETTINGS[`${section}.defaultStore`]}`);
    }
  }
  const source = configuration.parameters?.configurationService;
  if (source !== undefined && source !== configuration.application?.configurationService) {
    found.push(`parameters.configurationService: use ${FORMER_SETTINGS["parameters.configurationService"]}`);
  }
  if (found.length) {
    useLog("WARN", ["Settings of Webda 3 without effect in the configuration:", ...found].join("\n  "));
  }
}
