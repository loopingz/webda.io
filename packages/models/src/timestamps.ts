/**
 * The date attributes of a model that Webda maintains
 */
export interface ModelTimestamps {
  /**
   * Attribute tagged `@createdAt`: set when the object is created, unless the creation gives it
   */
  createdAt?: string;
  /**
   * Attribute tagged `@updatedAt`: set on every write of the object
   */
  updatedAt?: string;
}

/**
 * The attributes of a model tagged `@createdAt` and `@updatedAt`, its own or inherited
 *
 * The compiler records them in the metadata of the model (`Metadata.Timestamps`). A model tagging none has no date
 * set by Webda, whatever its attributes are named.
 * @param model - the model class
 * @returns the attributes, empty when the model tags none
 */
export function getTimestamps(model: unknown): ModelTimestamps {
  return (model as any)?.Metadata?.Timestamps ?? {};
}
