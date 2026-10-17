package io.dsh.iam;

import ch.jacem.for_keycloak.email_otp_authenticator.EmailOTPFormAuthenticator;
import ch.jacem.for_keycloak.email_otp_authenticator.EmailOTPFormAuthenticatorFactory;
import org.keycloak.authentication.Authenticator;
import org.keycloak.authentication.AuthenticationFlowContext;
import org.keycloak.authentication.AuthenticationFlowError;
import org.keycloak.models.KeycloakSession;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;

/** Policy adapter only. Delivery, generation, expiry, resends and throttling stay upstream. */
public final class VerifiedEmailOtpFactory extends EmailOTPFormAuthenticatorFactory {
    @Override public String getId() { return "dsh-verified-email-otp"; }
    @Override public String getDisplayType() { return "DSH verified email OTP"; }
    @Override public Authenticator create(KeycloakSession session) { return new VerifiedEmailOtp(); }

    static final class VerifiedEmailOtp extends EmailOTPFormAuthenticator {
        private boolean eligible(AuthenticationFlowContext context) {
            var user = context.getUser();
            var config = context.getAuthenticatorConfig();
            // Role/IP/device skips are unsuitable when email OTP is the only credential.
            boolean safe = config != null && "false".equals(config.getConfig().get("ip-trust-enabled"))
                && "false".equals(config.getConfig().get("device-trust-enabled"))
                && config.getConfig().getOrDefault("user-role", "").isBlank();
            if (safe && user != null && user.isEnabled() && user.isEmailVerified()
                && user.getEmail() != null && !user.getEmail().isBlank()) return true;
            deny(context);
            return false;
        }
        private void deny(AuthenticationFlowContext context) {
            context.failureChallenge(AuthenticationFlowError.INVALID_CREDENTIALS,
                context.form().setError("invalidUserMessage").createErrorPage(jakarta.ws.rs.core.Response.Status.BAD_REQUEST));
        }
        @Override public void authenticate(AuthenticationFlowContext context) {
            if (eligible(context)) super.authenticate(context);
        }
        @Override public void action(AuthenticationFlowContext context) {
            if (!eligible(context)) return;
            var auth = context.getAuthenticationSession();
            int attempts = Integer.parseInt(auth.getAuthNote("dsh-email-attempts") == null ? "0" : auth.getAuthNote("dsh-email-attempts"));
            if (attempts >= 5) { deny(context); return; }
            var form = context.getHttpRequest().getDecodedFormParameters();
            String supplied = form.getFirst(OTP_FORM_CODE_INPUT_NAME), expected = auth.getAuthNote(AUTH_NOTE_OTP_KEY);
            if (!form.containsKey(OTP_FORM_RESEND_ACTION_NAME) && supplied != null) {
                auth.setAuthNote("dsh-email-attempts", Integer.toString(attempts + 1));
                if (expected != null && MessageDigest.isEqual(supplied.getBytes(StandardCharsets.UTF_8), expected.getBytes(StandardCharsets.UTF_8))) {
                    // Atomically consume across concurrent requests/nodes, without putting the code in the key.
                    try {
                        String digest = java.util.HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(expected.getBytes(StandardCharsets.UTF_8)));
                        String key = "dsh-email-consumed:" + auth.getParentSession().getId() + ":" + auth.getTabId() + ":" + auth.getAuthNote(AUTH_NOTE_OTP_CREATED_AT) + ":" + digest;
                        if (!context.getSession().singleUseObjects().putIfAbsent(key, 900)) { deny(context); return; }
                    } catch (Exception e) { deny(context); return; }
                }
            }
            super.action(context);
        }
    }
}
