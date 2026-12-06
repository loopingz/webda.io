import React, { type ComponentProps } from "react";
import MDXComponents from "@theme-original/MDXComponents";
import type { MDXComponentsObject } from "@theme/MDXComponents";

/** Wrap markdown tables in a scroll container so narrow tables fill 100% width and wide tables scroll horizontally. */
const CustomMDXComponents: MDXComponentsObject = {
  ...MDXComponents,
  table: (props: ComponentProps<"table">) => (
    <div className="webda-table-scroll">
      <table {...props} />
    </div>
  ),
};

export default CustomMDXComponents;
