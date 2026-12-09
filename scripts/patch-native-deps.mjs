// Runs after every `npm install` / `npm ci` (package.json -> postinstall), also on Codemagic.
//
// @capacitor-community/apple-sign-in 7.1.0 is the current release and works with
// Capacitor 8, but its Package.swift asks Swift Package Manager for
// capacitor-swift-pm "from: 7.0.0" (that is, below 8.0.0), while the app pins 8.x.
// SPM would refuse to resolve both, so the constraint is lifted to 8 here.
// Remove this once the plugin publishes a Capacitor 8 release.
import fs from 'fs';

const file = 'node_modules/@capacitor-community/apple-sign-in/Package.swift';
if (fs.existsSync(file)) {
  const src = fs.readFileSync(file, 'utf8');
  const out = src.replace(
    /(capacitor-swift-pm\.git", from: )"7\.0\.0"/,
    '$1"8.0.0"'
  );
  if (out !== src) {
    fs.writeFileSync(file, out);
    console.log('patch-native-deps: apple-sign-in now uses capacitor-swift-pm 8');
  }
}

// The plugin starts Apple's sheet without telling it which window to appear over
// (no presentationContextProvider), from a background thread. An iPhone finds the
// window anyway; an iPad does not, and the sheet fails at once ("Apple sign-in could
// not be completed" - App Review, iPad Air, Dec 2026). The sheet is started on the
// main thread and anchored to the app's window.
const swift = 'node_modules/@capacitor-community/apple-sign-in/ios/Sources/SignInWithApple/Plugin.swift';
if (fs.existsSync(swift)) {
  let src = fs.readFileSync(swift, 'utf8');
  if (!src.includes('ASAuthorizationControllerPresentationContextProviding')) {
    const before = src;
    src = src.replace(
      /        let authorizationController = ASAuthorizationController\(authorizationRequests: \[request\]\)\n        authorizationController\.delegate = self\n        authorizationController\.performRequests\(\)/,
      `        DispatchQueue.main.async {
            let authorizationController = ASAuthorizationController(authorizationRequests: [request])
            authorizationController.delegate = self
            authorizationController.presentationContextProvider = self
            authorizationController.performRequests()
        }`
    );
    src = src.replace('import AuthenticationServices\n', 'import AuthenticationServices\nimport UIKit\n');
    src += `
extension SignInWithApple: ASAuthorizationControllerPresentationContextProviding {
    public func presentationAnchor(for controller: ASAuthorizationController) -> ASPresentationAnchor {
        if let window = self.bridge?.webView?.window { return window }
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        if let window = scenes.flatMap({ $0.windows }).first(where: { $0.isKeyWindow }) { return window }
        return ASPresentationAnchor()
    }
}
`;
    if (src.includes('presentationContextProvider = self') && before !== src) {
      fs.writeFileSync(swift, src);
      console.log('patch-native-deps: apple-sign-in anchors its sheet to the app window (iPad)');
    } else {
      console.error('patch-native-deps: apple-sign-in Plugin.swift has changed; iPad fix NOT applied');
      process.exitCode = 1;
    }
  }
}
