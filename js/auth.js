/**
 * js/auth.js
 * 
 * Kruzly Authentication using Firebase Auth SDK + Hostinger MySQL Synchronization.
 * Supports Email/Password, Google Sign-In (with popup-blocker redirect fallback),
 * In-Page Password Reset Modal, and Idempotent Multi-Instance Protection.
 */

import { auth } from "./firebase-init.js";
import {
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  signInWithPopup,
  signInWithRedirect,
  getRedirectResult,
  GoogleAuthProvider,
  sendPasswordResetEmail,
  signOut,
  onAuthStateChanged,
  updateProfile
} from "https://www.gstatic.com/firebasejs/12.17.0/firebase-auth.js";

import { api } from "./Kruzly-api.js?v=20261001-v2";
import { initDynamicNav } from "./nav-helper.js?v=20261125-v1";

// ============================================================
// SINGLETON MODULE PROTECTION
// ============================================================
// Prevent duplicate execution if multiple scripts/bundles import auth.js
if (window.__KRUZLY_AUTH_INITIALIZED__) {
  console.debug("[Kruzly Auth] Auth module already loaded, reusing instance.");
}
window.__KRUZLY_AUTH_INITIALIZED__ = true;

let isGoogleSigningIn = false;
let forgotCooldownTimer = null;

// ============================================================
// STATE & STORAGE
// ============================================================

export function getStoredUser() {
  const stored = localStorage.getItem("Kruzly_user");
  if (!stored) return null;
  try {
    return JSON.parse(stored);
  } catch {
    return null;
  }
}

export function setStoredUser(user) {
  if (!user) {
    localStorage.removeItem("Kruzly_user");
  } else {
    localStorage.setItem("Kruzly_user", JSON.stringify(user));
  }
}

export function clearStoredUser() {
  localStorage.removeItem("Kruzly_user");
  localStorage.removeItem("Kruzly_tokens");
}

export function isAdminUser(user) {
  if (!user) return false;
  const role = String(user.role || "").trim().toLowerCase();
  if (role === "admin" || role === "super_admin") return true;
  const email = String(user.email || "").trim().toLowerCase();
  return [
    "ayan@kruzly.com",
    "ayan@kruizly.com",
    "admin@kruzly.com",
    "admin@kruizly.com",
    "ayanchougle@gmail.com",
    "carrentpedatabase@gmail.com",
    "currentpedatabase@gmail.com"
  ].includes(email);
}

export function isManagerUser(user) {
  if (!user) return false;
  if (isAdminUser(user)) return true;
  const role = String(user.role || "").trim().toLowerCase();
  return role === "manager";
}

export function isExecutiveUser(user) {
  if (!user) return false;
  if (isAdminUser(user) || isManagerUser(user)) return true;
  const role = String(user.role || "").trim().toLowerCase();
  return role === "executive";
}

export function isAccountantUser(user) {
  if (!user) return false;
  if (isAdminUser(user)) return true;
  const role = String(user.role || "").trim().toLowerCase();
  return role === "accountant";
}

export function getCurrentUser() {
  const stored = getStoredUser();
  if (auth.currentUser) {
    const isAdmin = isAdminUser({ email: auth.currentUser.email, role: stored?.role });
    return {
      uid: auth.currentUser.uid,
      id: auth.currentUser.uid,
      email: auth.currentUser.email,
      name: auth.currentUser.displayName || stored?.name || "User",
      role: isAdmin ? "admin" : (stored?.role || "customer"),
      status: stored?.status || "active",
      ...stored
    };
  }
  if (stored && isAdminUser(stored)) {
    stored.role = "admin";
  }
  return stored;
}

export function isLoggedIn() {
  return !!auth.currentUser || !!getStoredUser();
}

export async function checkAuth() {
  const stored = getStoredUser();
  return new Promise((resolve) => {
    let resolved = false;

    // Safety timeout: Never let the page hang indefinitely on localhost or slow networks
    const timer = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        if (stored && (stored.uid || stored.id || stored.email)) {
          resolve(true);
        } else {
          resolve(false);
        }
      }
    }, 2500);

    const unsubscribe = onAuthStateChanged(auth, async (user) => {
      if (resolved) return;
      resolved = true;
      clearTimeout(timer);
      unsubscribe();
      if (user) {
        const isAdmin = isAdminUser({ email: user.email });
        const initialUser = {
          uid: user.uid,
          id: user.uid,
          email: user.email,
          name: user.displayName || stored?.name || "User",
          role: isAdmin ? "admin" : (stored?.role || "customer"),
          status: stored?.status || "active",
          ...stored
        };
        
        if (!getStoredUser() || (isAdmin && getStoredUser()?.role !== "admin")) {
          setStoredUser(initialUser);
        }

        try {
          const syncRes = await api.post("/users/sync", {
            name: user.displayName || initialUser.name,
            email: user.email || initialUser.email
          }).catch(() => null);

          if (syncRes && syncRes.user) {
            if (isAdmin) syncRes.user.role = "admin";
            setStoredUser(syncRes.user);
          }
        } catch (_) {}
        resolve(true);
      } else {
        if (stored && (stored.uid || stored.id || stored.email)) {
          resolve(true);
        } else {
          clearStoredUser();
          resolve(false);
        }
      }
    });
  });
}

export function requireAuth(redirectTo = "index.html?next=") {
  if (!isLoggedIn()) {
    const safeNext = encodeURIComponent(window.location.pathname + window.location.search);
    window.location.href = redirectTo + safeNext;
    return false;
  }
  return true;
}

// ============================================================
// AUTHENTICATION OPERATIONS
// ============================================================

export async function login(email, password) {
  if (!email || !password) {
    throw new Error("Email and password are required.");
  }

  const credential = await signInWithEmailAndPassword(auth, email.trim(), password);
  const user = credential.user;

  const isAdmin = isAdminUser({ email: user.email });
  const initialUser = {
    uid: user.uid,
    id: user.uid,
    email: user.email,
    name: user.displayName || "Driver",
    role: isAdmin ? "admin" : "customer"
  };
  setStoredUser(initialUser);

  // Sync with MySQL database on Hostinger
  try {
    const syncRes = await api.post("/users/sync", {
      email: user.email,
      name: user.displayName || ""
    }).catch(() => null);
    if (syncRes && syncRes.user) {
      if (isAdmin) syncRes.user.role = "admin";
      setStoredUser(syncRes.user);
    }
  } catch (err) {
    console.warn("Backend user sync notice:", err);
  }

  initDynamicNav();
  updateIndexAuthView(user);
  return { success: true, user };
}

export async function register(email, password, name, phone = "") {
  if (!email || !password || !name) {
    throw new Error("Full name, email, and password are required.");
  }

  const credential = await createUserWithEmailAndPassword(auth, email.trim(), password);
  const user = credential.user;

  try {
    await updateProfile(user, { displayName: name.trim() });
  } catch (_) {}

  const initialUser = {
    uid: user.uid,
    id: user.uid,
    email: user.email,
    name: name.trim(),
    role: "customer"
  };
  setStoredUser(initialUser);

  // Sync new user with MySQL database on Hostinger
  try {
    const syncRes = await api.post("/users/sync", {
      name: name.trim(),
      email: user.email,
      phone: phone ? phone.trim() : ""
    }).catch(() => null);
    if (syncRes && syncRes.user) {
      setStoredUser(syncRes.user);
    }
  } catch (err) {
    console.warn("Backend user sync notice:", err);
  }

  initDynamicNav();
  updateIndexAuthView(user);
  return { success: true, user };
}

/**
 * Robust Google Sign-In with automatic redirect fallback when popups are blocked.
 */
export async function loginWithGoogle() {
  if (isGoogleSigningIn) {
    console.warn("[Kruzly Auth] Google sign-in already in progress.");
    return;
  }
  isGoogleSigningIn = true;

  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: "select_account" });

  try {
    // Attempt modern popup sign-in
    const result = await signInWithPopup(auth, provider);
    return await handleSuccessfulAuthUser(result.user);
  } catch (err) {
    const errCode = err?.code || "";
    // If popup was blocked or closed immediately by an aggressive browser popup blocker, seamlessly fall back to redirect
    if (errCode === "auth/popup-blocked" || errCode === "auth/cancelled-popup-request") {
      console.info("[Kruzly Auth] Popup blocked or cancelled. Falling back to signInWithRedirect...");
      try {
        sessionStorage.setItem("Kruzly_auth_redirect_pending", "1");
        await signInWithRedirect(auth, provider);
        return;
      } catch (redirectErr) {
        console.error("[Kruzly Auth] Redirect Sign-In error:", redirectErr);
        throw redirectErr;
      }
    }
    throw err;
  } finally {
    isGoogleSigningIn = false;
  }
}

async function handleSuccessfulAuthUser(user) {
  if (!user) return null;
  const isAdmin = isAdminUser({ email: user.email });
  const initialUser = {
    uid: user.uid,
    id: user.uid,
    email: user.email,
    name: user.displayName || "Google User",
    role: isAdmin ? "admin" : "customer"
  };
  setStoredUser(initialUser);

  try {
    const syncRes = await api.post("/users/sync", {
      name: user.displayName || "Google User",
      email: user.email || "",
      phone: user.phoneNumber || ""
    }).catch(() => null);
    if (syncRes && syncRes.user) {
      if (isAdmin) syncRes.user.role = "admin";
      setStoredUser(syncRes.user);
    }
  } catch (err) {
    console.warn("Backend Google sync notice:", err);
  }

  initDynamicNav();
  updateIndexAuthView(user);
  return { success: true, user };
}

/**
 * Handle incoming redirect result from Google Sign-In (if popup fell back to redirect)
 */
async function processRedirectResult() {
  try {
    const result = await getRedirectResult(auth);
    if (result && result.user) {
      sessionStorage.removeItem("Kruzly_auth_redirect_pending");
      await handleSuccessfulAuthUser(result.user);
      const nextUrl = getSafeNextUrl();
      if (window.location.pathname.endsWith("index.html") || window.location.pathname === "/") {
        window.location.href = nextUrl;
      }
    }
  } catch (err) {
    console.error("[Kruzly Auth] Error checking redirect result:", err);
  }
}

export async function resetPassword(email) {
  if (!email || !email.trim()) {
    throw new Error("Please enter your registered email address.");
  }
  await sendPasswordResetEmail(auth, email.trim());
  return { success: true, message: "Password reset link sent to your email." };
}

export async function logout() {
  try {
    await signOut(auth);
  } catch (_) {}
  clearStoredUser();
  initDynamicNav();
  updateIndexAuthView(null);
  window.location.href = "index.html";
}

// ============================================================
// UI HELPERS & ERROR HANDLING
// ============================================================

export function friendlyAuthError(error) {
  const code = error?.code || "";
  const msg = error?.message || String(error || "");

  if (code === "auth/invalid-credential" || code === "auth/wrong-password" || code === "auth/user-not-found") {
    return "Incorrect email or password. Please try again.";
  }
  if (code === "auth/email-already-in-use") {
    return "This email is already registered. Please log in instead.";
  }
  if (code === "auth/invalid-email") {
    return "Please enter a valid email address.";
  }
  if (code === "auth/weak-password") {
    return "Password should be at least 6 characters long.";
  }
  if (code === "auth/popup-closed-by-user") {
    return "Google Sign-In popup was closed before finishing.";
  }
  if (code === "auth/popup-blocked") {
    return "Popup was blocked by your browser. Redirecting you to complete sign-in...";
  }
  if (code === "auth/too-many-requests") {
    return "Too many unsuccessful attempts. Please try again in a few minutes or reset your password.";
  }
  if (code === "auth/network-request-failed") {
    return "Network error. Please check your internet connection.";
  }

  return msg || "An unexpected error occurred. Please try again.";
}

function setStatus(formOrEl, message, isError) {
  const el = formOrEl?.querySelector?.(".form-status") || (typeof formOrEl === "string" ? document.getElementById(formOrEl) : formOrEl);
  if (!el) return;

  el.textContent = message;
  el.style.display = message ? "block" : "none";
  el.style.color = isError ? "#ef476f" : "#06d6a0";

  if (isError) {
    el.classList.remove("success");
    el.classList.add("error");
  } else {
    el.classList.remove("error");
    el.classList.add("success");
  }
}

function wirePasswordToggles() {
  document.querySelectorAll(".password-box").forEach((box) => {
    const input = box.querySelector("input");
    const btn = box.querySelector(".toggle-password");
    if (!btn || !input) return;

    btn.setAttribute("aria-pressed", input.type === "text" ? "true" : "false");
    btn.setAttribute("aria-label", input.type === "text" ? "Hide password" : "Show password");
    btn.textContent = input.type === "text" ? "hide" : "show";

    // Avoid duplicate listeners
    if (btn.dataset.wiredToggle === "true") return;
    btn.dataset.wiredToggle = "true";

    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      const isHidden = input.type === "password" || input.getAttribute("type") === "password";
      const nextType = isHidden ? "text" : "password";
      input.type = nextType;
      input.setAttribute("type", nextType);
      btn.textContent = isHidden ? "hide" : "show";
      btn.setAttribute("aria-pressed", String(isHidden));
      btn.setAttribute("aria-label", isHidden ? "Hide password" : "Show password");
    });
  });
}

function getSafeNextUrl() {
  const params = new URLSearchParams(window.location.search);
  const next = params.get("next");
  if (!next) return "profile.html";
  if (/^https?:\/\//.test(next) || next.startsWith("//")) return "profile.html";
  return next;
}

export function updateIndexAuthView(user) {
  const guestView = document.getElementById("authGuestView");
  const userView = document.getElementById("authUserView");
  const userNameEl = document.getElementById("authUserName");

  if (!guestView || !userView) return;

  if (user) {
    guestView.hidden = true;
    userView.hidden = false;
    if (userNameEl) {
      const name = user.displayName || user.name || (user.email ? user.email.split("@")[0] : "Driver");
      userNameEl.textContent = name;
    }
  } else {
    guestView.hidden = false;
    userView.hidden = true;
  }
}

function formatToLocalDateTime(date) {
  const pad = (n) => String(n).padStart(2, "0");
  const y = date.getFullYear();
  const m = pad(date.getMonth() + 1);
  const d = pad(date.getDate());
  const h = pad(date.getHours());
  const min = pad(date.getMinutes());
  return `${y}-${m}-${d}T${h}:${min}`;
}

function wireQuickBookingDates() {
  const pickupEl = document.getElementById("quickPickup");
  const dropEl = document.getElementById("quickDrop");
  if (!pickupEl || !dropEl) return;
  if (pickupEl.dataset.wiredDates === "true") return;
  pickupEl.dataset.wiredDates = "true";

  const now = new Date();
  const remainder = 30 - (now.getMinutes() % 30);
  const start = new Date(now.getTime() + remainder * 60 * 1000);

  const minNow = formatToLocalDateTime(now);
  pickupEl.min = minNow;

  if (!pickupEl.value) {
    pickupEl.value = formatToLocalDateTime(start);
  }
  const initialPickup = new Date(pickupEl.value);
  const minInitialDrop = new Date((!isNaN(initialPickup.getTime()) ? initialPickup.getTime() : start.getTime()) + 24 * 60 * 60 * 1000);
  dropEl.min = formatToLocalDateTime(minInitialDrop);

  if (!dropEl.value || new Date(dropEl.value) < minInitialDrop) {
    dropEl.value = formatToLocalDateTime(minInitialDrop);
  }

  pickupEl.addEventListener("change", () => {
    if (pickupEl.value < pickupEl.min) {
      pickupEl.value = pickupEl.min;
    }
    const pDate = new Date(pickupEl.value);
    if (!isNaN(pDate.getTime())) {
      const minDrop = new Date(pDate.getTime() + 24 * 60 * 60 * 1000);
      dropEl.min = formatToLocalDateTime(minDrop);
      const currentDrop = new Date(dropEl.value);
      if (!currentDrop || isNaN(currentDrop.getTime()) || currentDrop < minDrop) {
        dropEl.value = formatToLocalDateTime(minDrop);
      }
    }
  });

  dropEl.addEventListener("change", () => {
    const pDate = new Date(pickupEl.value);
    const dDate = new Date(dropEl.value);
    if (!isNaN(pDate.getTime())) {
      const minDrop = new Date(pDate.getTime() + 24 * 60 * 60 * 1000);
      if (isNaN(dDate.getTime()) || dDate < minDrop) {
        alert("Booking duration must be a minimum of 24 hours (1 full day). Drop time set to 24 hours from pickup.");
        dropEl.value = formatToLocalDateTime(minDrop);
      }
    }
  });
}

// ============================================================
// FORGOT PASSWORD MODAL CONTROLLER
// ============================================================

export function ensureForgotPasswordModal() {
  let modal = document.getElementById("forgotPasswordModal");
  if (modal) return modal;

  // Dynamically inject if not in page DOM
  modal = document.createElement("div");
  modal.id = "forgotPasswordModal";
  modal.className = "kr-modal-overlay";
  modal.style.display = "none";
  modal.setAttribute("aria-hidden", "true");
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-labelledby", "forgotPasswordTitle");

  modal.innerHTML = `
    <div class="kr-modal-card">
      <button type="button" class="kr-modal-close" id="closeForgotModal" aria-label="Close modal">&times;</button>
      <div class="kr-modal-header">
        <div class="kr-modal-icon">
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#4b90ff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect>
            <path d="M7 11V7a5 5 0 0 1 10 0v4"></path>
          </svg>
        </div>
        <h3 id="forgotPasswordTitle" class="kr-modal-title">Reset Your Password</h3>
        <p class="kr-modal-subtitle">Enter your registered email address to receive a secure password reset link.</p>
      </div>
      <form id="forgotPasswordForm" class="kr-modal-form">
        <div class="input-group">
          <label for="forgotEmail">Registered Email</label>
          <input type="email" id="forgotEmail" placeholder="e.g. driver@example.com" required autocomplete="email" />
        </div>
        <p id="forgotStatus" class="form-status" role="status" aria-live="polite" style="display:none;"></p>
        <div class="kr-modal-actions" style="margin-top: 8px;">
          <button type="submit" id="sendForgotBtn" class="btn btn-dark btn-full">Send Reset Link</button>
        </div>
      </form>
    </div>
  `;
  document.body.appendChild(modal);
  return modal;
}

export function openForgotPasswordModal(prefillEmail = "") {
  const modal = ensureForgotPasswordModal();
  const form = document.getElementById("forgotPasswordForm");
  const emailInput = document.getElementById("forgotEmail");
  const statusEl = document.getElementById("forgotStatus");
  const submitBtn = document.getElementById("sendForgotBtn");

  if (statusEl) {
    statusEl.style.display = "none";
    statusEl.textContent = "";
  }

  if (emailInput) {
    emailInput.value = prefillEmail || emailInput.value || "";
  }

  wireForgotPasswordModalHandlers(modal);

  modal.style.display = "flex";
  modal.setAttribute("aria-hidden", "false");
  // Force reflow for CSS transition
  modal.offsetHeight;
  modal.classList.add("is-active");

  if (emailInput && !emailInput.value) {
    emailInput.focus();
  }
}

export function closeForgotPasswordModal() {
  const modal = document.getElementById("forgotPasswordModal");
  if (!modal) return;
  modal.classList.remove("is-active");
  modal.setAttribute("aria-hidden", "true");
  setTimeout(() => {
    if (!modal.classList.contains("is-active")) {
      modal.style.display = "none";
    }
  }, 250);
}

function wireForgotPasswordModalHandlers(modal) {
  if (modal.dataset.wiredModal === "true") return;
  modal.dataset.wiredModal = "true";

  const closeBtn = document.getElementById("closeForgotModal");
  if (closeBtn) {
    closeBtn.addEventListener("click", (e) => {
      e.preventDefault();
      closeForgotPasswordModal();
    });
  }

  modal.addEventListener("click", (e) => {
    if (e.target === modal) {
      closeForgotPasswordModal();
    }
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && modal.classList.contains("is-active")) {
      closeForgotPasswordModal();
    }
  });

  const form = document.getElementById("forgotPasswordForm");
  if (form) {
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const emailInput = document.getElementById("forgotEmail");
      const statusEl = document.getElementById("forgotStatus");
      const submitBtn = document.getElementById("sendForgotBtn");

      const email = emailInput?.value?.trim();
      if (!email) {
        setStatus(statusEl, "Please enter your registered email address.", true);
        return;
      }

      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = "Sending Link...";
      }

      try {
        await resetPassword(email);
        setStatus(statusEl, "Password reset link sent! Please check your inbox and spam folder.", false);

        // 30-second cooldown protection against repeated email sends
        let remaining = 30;
        if (submitBtn) {
          submitBtn.disabled = true;
          submitBtn.textContent = `Resend in ${remaining}s`;
          if (forgotCooldownTimer) clearInterval(forgotCooldownTimer);
          forgotCooldownTimer = setInterval(() => {
            remaining--;
            if (remaining <= 0) {
              clearInterval(forgotCooldownTimer);
              forgotCooldownTimer = null;
              submitBtn.disabled = false;
              submitBtn.textContent = "Send Reset Link";
            } else {
              submitBtn.textContent = `Resend in ${remaining}s`;
            }
          }, 1000);
        }
      } catch (err) {
        console.error("Password reset error:", err);
        setStatus(statusEl, friendlyAuthError(err), true);
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = "Send Reset Link";
        }
      }
    });
  }
}

// ============================================================
// FORM INITIALIZATION
// ============================================================

export function initAuthForms() {
  if (document.__authFormsInitialized) return;
  document.__authFormsInitialized = true;

  wirePasswordToggles();

  // 1. Google Sign-In Button
  const googleBtn = document.getElementById("googleLoginBtn") || document.getElementById("googleAuthBtn") || document.querySelector(".btn-google") || document.querySelector(".google-btn");
  const googleStatus = document.getElementById("googleAuthStatus");
  if (googleBtn && googleBtn.dataset.wiredAuth !== "true") {
    googleBtn.dataset.wiredAuth = "true";
    googleBtn.addEventListener("click", async (e) => {
      e.preventDefault();
      if (googleStatus) setStatus(googleStatus, "Connecting to Google...", false);
      googleBtn.disabled = true;

      try {
        const res = await loginWithGoogle();
        if (res && res.success) {
          if (googleStatus) setStatus(googleStatus, "Signed in successfully! Redirecting...", false);
          setTimeout(() => {
            window.location.href = getSafeNextUrl();
          }, 600);
        }
      } catch (err) {
        console.error("Google Auth Error:", err);
        if (googleStatus) setStatus(googleStatus, friendlyAuthError(err), true);
      } finally {
        googleBtn.disabled = false;
      }
    });
  }

  // 2. Login Form
  const loginForm = document.getElementById("loginForm") || document.querySelector(".login-form");
  if (loginForm && loginForm.dataset.wiredAuth !== "true") {
    loginForm.dataset.wiredAuth = "true";
    loginForm.addEventListener("submit", async (e) => {
      e.preventDefault();

      const emailInput = document.getElementById("loginEmail") || loginForm.querySelector('input[type="email"]') || loginForm.querySelector('[name="email"]');
      const passwordInput = document.getElementById("loginPassword") || loginForm.querySelector('input[type="password"]') || loginForm.querySelector('[name="password"]');

      const email = emailInput?.value?.trim();
      const password = passwordInput?.value;

      if (!email || !password) {
        setStatus(loginForm, "Email and password are required.", true);
        return;
      }

      const submitBtn = loginForm.querySelector('button[type="submit"]');
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = "Logging in...";
      }

      try {
        await login(email, password);
        setStatus(loginForm, "Login successful! Redirecting...", false);
        setTimeout(() => {
          window.location.href = getSafeNextUrl();
        }, 600);
      } catch (err) {
        console.error("Login Error:", err);
        setStatus(loginForm, friendlyAuthError(err), true);
      } finally {
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = "Login";
        }
      }
    });
  }

  // 3. Sign Up Form
  const signupForm = document.getElementById("signupForm") || document.querySelector(".signup-form");
  if (signupForm && signupForm.dataset.wiredAuth !== "true") {
    signupForm.dataset.wiredAuth = "true";
    signupForm.addEventListener("submit", async (e) => {
      e.preventDefault();

      const nameInput = document.getElementById("signupName") || signupForm.querySelector('[name="name"]') || signupForm.querySelector('input[type="text"]');
      const emailInput = document.getElementById("signupEmail") || signupForm.querySelector('[name="email"]') || signupForm.querySelector('input[type="email"]');
      const phoneInput = document.getElementById("signupPhone") || signupForm.querySelector('[name="phone"]') || signupForm.querySelector('input[type="tel"]');
      const passwordInput = document.getElementById("signupPassword") || signupForm.querySelector('[name="password"]') || signupForm.querySelector('input[type="password"]');
      const confirmInput = document.getElementById("confirmPassword") || signupForm.querySelector('[name="confirmPassword"]');

      const name = nameInput?.value?.trim();
      const email = emailInput?.value?.trim();
      const phone = phoneInput?.value?.trim() || "";
      const password = passwordInput?.value;
      const confirmPassword = confirmInput?.value;

      if (!name || !email || !password) {
        setStatus(signupForm, "Full name, email, and password are required.", true);
        return;
      }

      if (confirmInput && password !== confirmPassword) {
        setStatus(signupForm, "Passwords do not match.", true);
        return;
      }

      if (password.length < 6) {
        setStatus(signupForm, "Password must be at least 6 characters.", true);
        return;
      }

      const submitBtn = signupForm.querySelector('button[type="submit"]');
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = "Creating Account...";
      }

      try {
        await register(email, password, name, phone);
        setStatus(signupForm, "Account created successfully! Redirecting...", false);
        setTimeout(() => {
          window.location.href = getSafeNextUrl();
        }, 600);
      } catch (err) {
        console.error("Signup Error:", err);
        setStatus(signupForm, friendlyAuthError(err), true);
      } finally {
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = "Create Account";
        }
      }
    });
  }

  // 4. Quick Book & Sign Out on Index
  wireQuickBookingDates();

  const quickLogoutBtn = document.getElementById("quickLogoutBtn");
  if (quickLogoutBtn && quickLogoutBtn.dataset.wiredAuth !== "true") {
    quickLogoutBtn.dataset.wiredAuth = "true";
    quickLogoutBtn.addEventListener("click", (e) => {
      e.preventDefault();
      logout();
    });
  }

  const quickBookBtn = document.getElementById("quickBookBtn");
  if (quickBookBtn && quickBookBtn.dataset.wiredAuth !== "true") {
    quickBookBtn.dataset.wiredAuth = "true";
    const quickHubSelect = document.getElementById("quickHub");
    if (quickHubSelect) {
      api.get("/hubs?active=1").then((res) => {
        if (res?.success && Array.isArray(res.hubs) && res.hubs.length) {
          const prevVal = quickHubSelect.value || localStorage.getItem("Kruzly_selected_hub_id") || "";
          quickHubSelect.innerHTML = '<option value="" style="background:#0d131f;color:#fff;">All Operating Hubs</option>' +
            res.hubs.map((h) => `<option value="${h.id}" style="background:#0d131f;color:#fff;" ${String(h.id) === String(prevVal) ? "selected" : ""}>${h.name}${h.city ? " (" + h.city + ")" : ""}</option>`).join("");
          if (prevVal && res.hubs.some((h) => String(h.id) === String(prevVal))) {
            quickHubSelect.value = String(prevVal);
          }
        }
      }).catch(() => {});
    }

    quickBookBtn.addEventListener("click", () => {
      const p = document.getElementById("quickPickup")?.value;
      const d = document.getElementById("quickDrop")?.value;
      const hub = document.getElementById("quickHub")?.value;
      if (hub) {
        try { localStorage.setItem("Kruzly_selected_hub_id", String(hub)); } catch (_) {}
      }
      const params = new URLSearchParams();
      if (p && d) {
        params.set("pickup", p);
        params.set("drop", d);
      }
      if (hub) {
        params.set("hub", hub);
      }
      const qs = params.toString();
      window.location.href = qs ? `fleet.html?${qs}` : "fleet.html";
    });
  }

  // 5. In-Page Forgot Password Trigger (Prevents double prompt / double alert)
  document.querySelectorAll(".forgot-password").forEach((link) => {
    if (link.dataset.wiredForgot === "true") return;
    link.dataset.wiredForgot = "true";

    link.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      const loginEmailInput = document.getElementById("loginEmail") || document.querySelector('input[type="email"]');
      const email = loginEmailInput?.value?.trim() || "";
      openForgotPasswordModal(email);
    });
  });

  // 6. Global Logout Handlers
  document.querySelectorAll('[data-action="logout"]').forEach((btn) => {
    if (btn.dataset.wiredLogout === "true") return;
    btn.dataset.wiredLogout = "true";
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      if (confirm("Are you sure you want to log out?")) {
        logout();
      }
    });
  });
}

// Global Auth State Observer (Registered only once)
if (!window.__KRUZLY_AUTH_OBSERVER_REGISTERED__) {
  window.__KRUZLY_AUTH_OBSERVER_REGISTERED__ = true;

  onAuthStateChanged(auth, async (user) => {
    if (user) {
      const isAdmin = isAdminUser({ email: user.email });
      const initialUser = {
        uid: user.uid,
        id: user.uid,
        email: user.email,
        name: user.displayName || "Driver",
        role: isAdmin ? "admin" : "customer"
      };

      const existing = getStoredUser();
      if (!existing) {
        setStoredUser(initialUser);
      }

      try {
        const syncRes = await api.post("/users/sync", {
          name: user.displayName || "",
          email: user.email || ""
        }).catch(() => null);

        if (syncRes && syncRes.user) {
          if (isAdmin) syncRes.user.role = "admin";
          setStoredUser(syncRes.user);
        }
      } catch (_) {}

      updateIndexAuthView(user);
    } else {
      clearStoredUser();
      updateIndexAuthView(null);
    }
    initDynamicNav();
  });

  // Check for any pending redirect result from Google Sign-In
  processRedirectResult();
}

// Auto-initialize when loaded
if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initAuthForms);
} else {
  initAuthForms();
}

export default {
  login,
  register,
  loginWithGoogle,
  resetPassword,
  openForgotPasswordModal,
  closeForgotPasswordModal,
  logout,
  getCurrentUser,
  getStoredUser,
  setStoredUser,
  isLoggedIn,
  checkAuth,
  requireAuth,
  friendlyAuthError
};
