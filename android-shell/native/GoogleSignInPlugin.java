// Entrar con Google en la app de Android: Google no deja iniciar sesión dentro del WebView, así
// que aquí se pide la cuenta con el Credential Manager de Android y se devuelve el id_token a la
// web, que entra en Firebase igual que en el navegador (accounts:signInWithIdp).
// prepare.sh copia este archivo al proyecto Capacitor; MainActivity lo registra.
package io.github.windradefarren.dspweb;

import android.os.CancellationSignal;

import androidx.credentials.Credential;
import androidx.credentials.CredentialManager;
import androidx.credentials.CredentialManagerCallback;
import androidx.credentials.CustomCredential;
import androidx.credentials.GetCredentialRequest;
import androidx.credentials.GetCredentialResponse;
import androidx.credentials.exceptions.GetCredentialCancellationException;
import androidx.credentials.exceptions.GetCredentialException;
import androidx.credentials.exceptions.NoCredentialException;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.google.android.libraries.identity.googleid.GetSignInWithGoogleOption;
import com.google.android.libraries.identity.googleid.GoogleIdTokenCredential;

import java.util.concurrent.Executors;

@CapacitorPlugin(name = "GoogleSignIn")
public class GoogleSignInPlugin extends Plugin {
    // signIn({ clientId, nonce }) → { idToken, email }. clientId es el cliente WEB de Google
    // (el token sale con ese destinatario, que es el que acepta Firebase).
    @PluginMethod
    public void signIn(PluginCall call) {
        String clientId = call.getString("clientId");
        if (clientId == null || clientId.isEmpty()) { call.reject("Falta el ID de cliente de Google", "CONFIG"); return; }
        GetSignInWithGoogleOption.Builder opt = new GetSignInWithGoogleOption.Builder(clientId);
        String nonce = call.getString("nonce");
        if (nonce != null && !nonce.isEmpty()) opt.setNonce(nonce);
        GetCredentialRequest req = new GetCredentialRequest.Builder().addCredentialOption(opt.build()).build();
        CredentialManager.create(getContext()).getCredentialAsync(getActivity(), req, new CancellationSignal(), Executors.newSingleThreadExecutor(),
            new CredentialManagerCallback<GetCredentialResponse, GetCredentialException>() {
                @Override
                public void onResult(GetCredentialResponse r) {
                    Credential c = r.getCredential();
                    if (c instanceof CustomCredential && GoogleIdTokenCredential.TYPE_GOOGLE_ID_TOKEN_CREDENTIAL.equals(c.getType())) {
                        try {
                            GoogleIdTokenCredential g = GoogleIdTokenCredential.createFrom(c.getData());
                            JSObject o = new JSObject();
                            o.put("idToken", g.getIdToken());
                            o.put("email", g.getId());
                            call.resolve(o);
                        } catch (Exception e) { call.reject("Respuesta de Google no válida", "UNEXPECTED", e); }
                    } else call.reject("Respuesta inesperada de Google", "UNEXPECTED");
                }

                @Override
                public void onError(GetCredentialException e) {
                    String code = e instanceof GetCredentialCancellationException ? "CANCELED" : e instanceof NoCredentialException ? "NO_CREDENTIAL" : "ERROR";
                    String msg = e.getMessage() != null ? e.getMessage() : e.getType();
                    call.reject(msg, code, e);
                }
            });
    }
}
