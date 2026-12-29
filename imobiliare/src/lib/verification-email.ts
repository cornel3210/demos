import { socialConfig } from "./social-config";
import { HttpError } from "./http";

export async function sendVerificationEmail(email: string, code: string, deleting: boolean) {
  const config = socialConfig();
  if (!config.enabled) throw new HttpError(404, "Social authentication is not enabled.");
  const { default: nodemailer } = await import("nodemailer");
  const transport = nodemailer.createTransport({
    host: config.smtp.host, port: config.smtp.port, secure: config.smtp.port === 465,
    requireTLS: true, tls: { minVersion: "TLSv1.2", rejectUnauthorized: true },
    auth: { user: config.smtp.user, pass: config.smtp.password },
    connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 15000,
  });
  try {
    const result = await transport.sendMail({
      from: config.smtp.from, to: email,
      subject: deleting ? "Confirm HomeAtlas account deletion" : "Verify your HomeAtlas email",
      text: `${deleting ? "To confirm permanent deletion of your HomeAtlas account" : "To finish signing in to HomeAtlas"}, enter this code:\n\n${code}\n\nIt expires with your current ten-minute sign-in request. Never share it. If you did not request this, ignore this email.`,
      disableFileAccess: true, disableUrlAccess: true,
    });
    if (!result.accepted.length || result.rejected.length) throw new Error("Verification recipient was rejected.");
  } catch (error) {
    console.error("Verification email failed", { errorType: error instanceof Error ? error.name : "unknown" });
    throw new HttpError(503, "Could not send your verification code. Try again later.");
  } finally { transport.close(); }
}
