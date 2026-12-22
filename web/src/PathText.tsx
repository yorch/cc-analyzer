import { Fragment } from "react";

/** A path that may wrap after any slash, so a narrow column breaks it between
 *  directories instead of in the middle of a name. A `[root]` tag stays whole. */
export function PathText({ path }: { path: string }) {
  return path.split(/\/(?![^[]*\])/).map((part, i) => (
    // biome-ignore lint/suspicious/noArrayIndexKey: segments are positional and never reordered
    <Fragment key={i}>
      {i > 0 && (
        <>
          /<wbr />
        </>
      )}
      {part}
    </Fragment>
  ));
}
