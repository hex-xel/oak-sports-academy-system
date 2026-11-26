import { notFound } from "next/navigation";
import { RetentionRehearsal } from "./RetentionRehearsal";

/** Mount the synthetic workflow only in the development Admin portal. */
export default function RetentionRehearsalPage(): React.JSX.Element {
  if (process.env.NODE_ENV !== "development") notFound();
  return <RetentionRehearsal />;
}
