import { redirect } from "next/navigation";

/** Keep the original prototype URL working after moving it into Students. */
export default function CartPrototypeRedirect(): never {
  redirect("/students/churn-risk");
}
