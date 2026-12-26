/** The part of js-yaml 3 that is used here. */
declare module "js-yaml" {
  class Type {
    constructor(tag: string, options: { kind: "scalar" | "sequence" | "mapping"; resolve?: (data: unknown) => boolean });
  }
  class Schema {
    constructor(definition: { include?: Schema[]; implicit?: Type[]; explicit?: Type[] });
  }
  const yaml: {
    Type: typeof Type;
    Schema: typeof Schema;
    FAILSAFE_SCHEMA: Schema;
    safeLoad(text: string, options: { schema: Schema }): unknown;
  };
  export default yaml;
}
