import type { Metadata } from "next";
import { AuthShell } from "@/components/auth/auth-shell";
import SignUpForm from "./sign-up-form";

export const metadata: Metadata = {
  title: "Create Merchant Account | TapYeti",
  description:
    "Create your TapYeti merchant account to accept contactless USD₮ and CELO payments on Celo Mainnet.",
};

export default function SignUpPage() {
  return (
    <AuthShell
      eyebrow="New merchant"
      title="Create your account."
      description="Register with your business email and a strong password. You will set up your business profile and verify your Celo receiving wallet inside the workspace."
      asideHeading="Launch a contactless Celo payment point in minutes."
      asideDescription="Create your TapYeti merchant account with email and password, register your business name, and cryptographically verify the Celo Mainnet wallet that receives your payments."
      mobileBannerTitle="Create your merchant workspace"
      mobileBannerDescription="Accept USD₮ and native CELO directly to your verified wallet."
      backHref="/sign-in"
      backLabel="Sign in instead"
    >
      <SignUpForm />
    </AuthShell>
  );
}
