import { useEffect, type ReactNode } from 'react';
import { Link } from 'wouter';
import { ArrowLeft } from 'lucide-react';
import { ThemeSelector } from '@/components/theme-selector';
import { BrandLogo } from '@/components/brand-logo';
import { Rainbow } from '@/components/rainbow-text';

type LegalSection = { id: string; title: string; body: ReactNode };

const privacySections: LegalSection[] = [
  {
    id: 'scope',
    title: '1. Who is responsible and what this notice covers',
    body: <>
      <p>HABLAR is the company name used in this notice. Our current pre-launch website introduces HABLAR and offers an optional form to request one launch update. It also has a form to apply to be a HABLAR agent, and a sign-in for agents, both described under <a href="#agent-registration">Agent registration and sign-in</a>. It also has a form to register as a caller, and a sign-in for registered callers, described under <a href="#caller-registration">Caller registration and sign-in</a>. The website does not offer a listening service or conversations.</p>
      <p><strong>Owner/legal review required:</strong> the operator’s legal name, address, country of establishment, data-controller (GDPR) or Data Fiduciary (India) identity, and privacy/grievance contact have not been supplied. Any required representative or Data Protection Officer must also be confirmed. These are unresolved disclosures, not finalized business facts.</p>
    </>,
  },
  {
    id: 'data',
    title: '2. Launch-update sign-up: information collected',
    body: <>
      <p>You may provide an email address, a phone number, or both. At least one is required to sign up. The browser sends these details, your consent, and your signup-agreement acceptance to HABLAR’s API. The API validates them, lowercases and trims email addresses, and checks phone numbers in international format. The calling-code selector helps format the number; it is not a request for your location.</p>
      <p>The sign-up record contains encrypted contact fields, keyed lookup digests to detect duplicates, a record identifier, encryption-key version, creation and consent timestamps, and consent, privacy-notice and agreement version labels. Only submissions with active consent and signup-agreement acceptance are accepted. Duplicate submissions may leave the earlier record unchanged; the same on-screen acknowledgment is shown for new and existing contacts to avoid revealing who signed up. A genuinely new signup triggers one administrator email with its submission time. It does not include your email address, phone number, or request or consent details.</p>
      <p>The launch-update form does not ask for a name, password, date of birth, or health information. Please do not put personal stories or sensitive information in contact fields. A phone number may reveal a country calling code. Network requests also expose technical information such as an IP address and browser/request metadata to the infrastructure handling them; the API uses the remote address for rate limiting. These are not columns in the sign-up record. Infrastructure logging and its retention need owner confirmation.</p>
    </>,
  },
  {
    id: 'purpose',
    title: '3. Purpose, consent and your choice',
    body: <>
      <p>This section is about the launch-update form; agent registration and caller registration have their own purpose and consent. The stated purpose of collecting your contact details for it is to send one HABLAR launch update, not ongoing marketing or SMS. If you provide an email address for a new signup, HABLAR sends one confirmation with the subject “You’re on the list — HABLAR is coming soon.” It confirms that your signup was recorded; it is not the launch update. HABLAR may send the one launch update when it is ready; no launch date is promised. A new signup also triggers one administrator email with the submission time, without your email address or phone number. Phone-only signups do not receive email, and duplicates do not trigger additional messages.</p>
      <p>You choose whether to sign up and which contact method to provide. You can browse without signing up. The consent checkbox is not preselected. Consent for the launch update is separate from agreeing to the signup terms. Where GDPR applies, consent is the intended basis for this contact use; the owner must confirm the legal basis for any separate infrastructure/security processing. Where applicable and in force, the DPDP Act also requires valid consent for this stated purpose.</p>
      <p>You may withdraw consent at any time without affecting the lawfulness of processing before withdrawal. Withdrawal should stop future consent-based launch contact. It does not automatically make earlier processing unlawful. The current site has no withdrawal control. Not submitting avoids this collection; closing the page after submitting does not withdraw consent or delete a saved record.</p>
    </>,
  },
  {
    id: 'protection',
    title: '4. Stored contact-data protections',
    body: <>
      <p>The API encrypts email and phone fields with AES-GCM before writing them to PostgreSQL. It separately creates keyed HMAC-SHA256 lookup digests for duplicate detection. The database stores ciphertext rather than readable contact fields. Encryption and lookup keys are derived from a server-side secret, not stored as contact fields. Digests and encrypted records are still personal data, not anonymous data.</p>
      <p>The sign-up API returns a confirmation message, not stored contact details, and validation errors do not echo submitted values. Encryption reduces exposure but does not guarantee absolute security: someone with the necessary keys and access can decrypt contact data. The owner must verify operational access controls, backups, incident handling and any legally required breach notifications. This notice is not a security certification.</p>
      <p>An authorised HABLAR administrator can view waitlist email addresses, phone numbers and signup dates in a password-protected admin area. Each time contacts are displayed there, the application records in its activity log which administrator account viewed them and when, with that session’s IP address and browser information. The contact details themselves are not copied into the log.</p>
    </>,
  },
  {
    id: 'agent-registration',
    title: '5. Agent registration and sign-in',
    body: <>
      <p><strong>What is collected:</strong> your name, date of birth, country, state, city, pincode (in India) or postal code (elsewhere), address, email address, mobile number with its country code, your answer about yourself and why you want to be an agent, and a password you choose. All are required except the second address line and, outside India, the postal code; state and city are not required where none are listed for your choice. Please do not include health or other sensitive information you do not want reviewed. Your age is worked out from your date of birth, and applicants under 18 are refused automatically. HABLAR does not verify your identity or age. The record also holds how it was added, whether it is active, creation and update times, the time you consented and the privacy notice version you consented under. Network requests also expose technical information such as your IP address to the infrastructure handling them; the API uses the address for rate limiting and does not store it in the agent record.</p>
      <p><strong>Why:</strong> to review your application to be an agent. Where GDPR applies, consent is the intended basis; where applicable and in force, the DPDP Act also requires valid consent. The consent checkbox is not preselected, and you cannot register without ticking it. Registering does not guarantee that you will be accepted. Each registration is saved as inactive until reviewed, and you cannot sign in until an administrator makes it active.</p>
      <p><strong>Email verification:</strong> when you ask for a code, HABLAR emails a six-digit code to the address you entered. The details you entered are not saved as a registration until you enter the code, and your password is not sent until then. Meanwhile the server keeps keyed digests of your email address and the code, when the code was sent and expires, and counts of codes requested and wrong attempts. The code expires after 10 minutes and works once. These temporary records are cleared when someone later requests a code, once they are more than an hour old and the code has expired.</p>
      <p><strong>Pincode lookup (India only):</strong> when India is the chosen country and you enter a six-digit pincode, HABLAR’s server may send that pincode to India Post’s public lookup service (api.postalpincode.in) to fill in the state and city. This happens before you submit the form or tick the consent box. If the service is unavailable, you choose the state and city yourself. For other countries, the postal code is optional and is not sent to any lookup service.</p>
      <p><strong>Protection:</strong> the personal details listed above that you enter or choose, or that are filled from your pincode, are each encrypted with AES-GCM before being written to PostgreSQL. Keyed HMAC-SHA256 digests of your email address and mobile number are kept to detect duplicates. Record identifiers, encryption-key version, how the record was added, status, timestamps and the privacy notice version are not encrypted. Encryption does not guarantee absolute security. After you enter a correct code, the form tells you if that email address or mobile number is already registered. Your password is stored only as a salted scrypt value, itself encrypted, not as readable text.</p>
      <p><strong>Who can see it:</strong> an authorised HABLAR administrator can view, search and edit agent details and change their status in a password-protected admin area. The application does not keep an activity-log entry each time agent details are viewed. An administrator can also add an agent record directly; no consent through this checkbox is recorded for those records, or for registrations saved before the checkbox was added.</p>
      <p><strong>Emails:</strong> where email is configured and this notice is switched on, a new registration sends the administrator an email asking them to review it. It can include the time you registered but none of the details you entered. Apart from the verification code, no confirmation email is sent to you; the confirmation appears on screen. Delivery of the administrator email may fail while the registration remains saved.</p>
      <p><strong>Invitation:</strong> an administrator can email an active agent a one-time link to set a password. The email goes to the agent’s email address and normally includes their name and when the link expires. HABLAR keeps a keyed digest of the link’s token, when the link expires and when the mail server last accepted an invitation. An activity log records that the administrator requested it and whether sending succeeded, without the address or link.</p>
      <p><strong>Sign-in:</strong> an active agent signs in with a password chosen at registration or set from an invitation, or with a six-digit code emailed to their account address. The password is stored only as a salted scrypt value, itself encrypted, not as readable text. Signing in sets a cookie that is needed to keep you signed in; it is not used for advertising or analytics. HABLAR records session times, how a session ended, and your IP address and browser information at sign-in and sign-out, which an administrator can see with your name in Activity Logs. To limit repeated attempts, keyed digests of the email address or link and of the IP address are stored with attempt times. Making an agent inactive ends their sessions and cancels any unused invitation.</p>
      <p><strong>Owner/legal review required:</strong> the registration checkbox covers review of your application. Confirm and publish the legal basis for passwords, invitation, sign-in and security records, including for agents added by an administrator, and how long they are kept.</p>
      <p><strong>Withdrawal and deletion:</strong> the application currently has no control to withdraw consent or delete an agent record. <strong>Owner/legal review required:</strong> supply a contact route for withdrawal and rights requests, and set how long agent applications are kept.</p>
    </>,
  },
  {
    id: 'caller-registration',
    title: '6. Caller registration and sign-in',
    body: <>
      <p><strong>What is collected:</strong> your first name, last name, email address, gender (you may choose “Prefer not to say”), date of birth, language preference and, if you choose to give it, your mobile number with its country code, and a password you choose. Your age is worked out from your date of birth, and applicants under 18 are refused automatically. HABLAR does not verify your identity, age or mobile number. Callers are registered separately from agents. Network requests also expose technical information such as your IP address to the infrastructure handling them; the API uses the address for rate limiting and does not store it in the caller record.</p>
      <p><strong>Why:</strong> to register you as a caller. Where GDPR applies, consent is the intended basis; where applicable and in force, the DPDP Act also requires valid consent. The consent checkbox is not preselected, and you cannot request a code without ticking it. Registering creates a caller sign-in. It does not provide a listening service or guarantee one.</p>
      <p><strong>Email verification:</strong> when you ask for a code, HABLAR emails a six-digit code to the address you entered. The details you entered are not saved as a registration until you enter the code, and your password is not sent until then. Until then the server keeps keyed digests of your email address and the code, when the code was sent and expires, and counts of codes requested and wrong attempts. The code expires after 10 minutes and works once. These temporary records are cleared when someone later requests a code, once they are more than an hour old and the code has expired.</p>
      <p><strong>What is stored:</strong> after verification, the details above are each encrypted with AES-GCM before being written to PostgreSQL. Keyed HMAC-SHA256 digests of your email address and any mobile number are kept to detect duplicates. Record identifiers, encryption-key version, the registration time, the time you consented and the privacy notice version are not encrypted. Encryption does not guarantee absolute security. After you enter a correct code, the form tells you if that email address or mobile number is already registered. Your password is stored only as a salted scrypt value, itself encrypted, not as readable text. Your HABLAR coin balance and the signup credit record are kept with your registration.</p>
      <p><strong>Sign-in:</strong> you can sign in with your email address and password, or with a six-digit code emailed to that address. A sign-in code expires after 10 minutes and works once; keyed digests and request counts are kept for it as for registration codes. Signing in sets a cookie that is needed to keep you signed in; it is not used for advertising or analytics. The server keeps a keyed digest of the session token, your caller record identifier and when the session started and expires. A session ends when you sign out or after at most 30 minutes. Signing out deletes the session record; an expired one is removed when it is next used or when another caller signs in after its longest lifetime has passed. Callers’ sign-ins are not listed in the administrator’s Activity Logs. To limit repeated attempts, keyed digests of the email address and of the IP address are stored with attempt times.</p>
      <p><strong>Who can see it:</strong> an authorised HABLAR administrator can view and search caller details in a password-protected admin area. The application does not keep an activity-log entry each time they are viewed. Apart from verification codes, no welcome email or administrator notification is sent when you register.</p>
      <p><strong>Retention and withdrawal:</strong> the application currently has no automatic deletion of caller records and no control to withdraw consent or delete one. <strong>Owner/legal review required:</strong> supply a contact route for withdrawal and rights requests, and set how long caller registrations are kept.</p>
    </>,
  },
  {
    id: 'providers',
    title: '7. Providers, disclosures and international transfers',
    body: <>
      <p>The website requests DM Sans, Montserrat and Inter through Google Fonts, requesting styles from Google’s font service and font files from its delivery servers. Those requests disclose network information such as your IP address and browser/request metadata to Google; the font request is separate from sign-up and does not intentionally send your form fields. See <a href="https://developers.google.com/fonts/faq/privacy">Google Fonts’ privacy explanation</a>.</p>
      <p>For new signups, the application uses an SMTP email service configured by the HABLAR operator to send the signup confirmation and an administrator notification. The confirmation includes the recipient email address. The administrator notification includes the submission time, but not your email address, phone number, or consent or request metadata. Email delivery may fail; the signup remains saved. Phone-only entries trigger the administrator email but do not receive a confirmation email. Agent registration and sign-in use the same email service for the administrator notice and agent invitations, and sends Indian pincodes to India Post’s lookup service as described under <a href="#agent-registration">Agent registration and sign-in</a>. Agent registration, caller registration and both sign-ins use the same email service to send verification and sign-in codes.</p>
      <p><strong>Owner/legal review required:</strong> the SMTP provider identity and contracting entity are not established by this notice and must be confirmed from the operator’s configuration before the provider can be named. Also confirm the live hosting and database providers, subprocessors, authorized recipients, processing/storage countries, log and backup locations, and launch-message provider. Where data crosses borders, confirm applicable GDPR transfer grounds and safeguards (such as an adequacy decision or appropriate contractual safeguards), how to obtain a copy, and any applicable Indian transfer restrictions. No specific storage country, transfer mechanism, processor agreement or localization guarantee is verified here.</p>
    </>,
  },
  {
    id: 'cookies',
    title: '8. Cookies, browser storage and analytics',
    body: <>
      <p>The current landing, legal, agent registration and caller registration pages do not implement advertising trackers, analytics events, or cookies/local storage for sign-up or registration. The agent and caller sign-in pages use a sign-in cookie each, described under <a href="#agent-registration">Agent registration and sign-in</a> and <a href="#caller-registration">Caller registration and sign-in</a>. Form state is held in the browser while the page is open; submitted records are stored by the server. This is a statement about these application pages, not a guarantee that hosting infrastructure or external font services never use cookies or logs.</p>
      <p><strong>Owner review required:</strong> verify live infrastructure cookies, access/security logs and any future analytics before making broader tracking claims or adding processing that needs notice or consent.</p>
    </>,
  },
  {
    id: 'retention',
    title: '9. Retention and deletion',
    body: <>
      <p>No automatic expiry or deletion schedule is implemented for sign-up, agent, caller, password, session or activity-log records in the current application. Records can remain in the database until an operator removes them; making an agent inactive does not delete the record. Sending an update would not, by itself, trigger deletion in this code.</p>
      <p><strong>Owner/legal review required:</strong> set and publish a specific retention period or clear criteria for contacts, agent applications, caller registrations, consent evidence, lookup digests, logs and backups. The schedule must address the launch update, withdrawal, an abandoned launch, any justified legal retention, and backup expiry. Do not assume contacts are deleted after the update. Applicable law may require erasure when consent is withdrawn or the purpose ends, subject to lawful exceptions; this still needs an operational process.</p>
    </>,
  },
  {
    id: 'rights',
    title: '10. Your applicable privacy rights',
    body: <>
      <p>Rights depend on the law that applies, its commencement dates, and any legal conditions or exceptions. This notice does not claim GDPR or DPDP certification or that every right applies to every visitor.</p>
      <ul>
        <li><strong>Under GDPR, where applicable:</strong> request access and a copy, correction, erasure, restriction of processing, and portability for qualifying data processed automatically on consent or contract. You may object where processing relies on legitimate interests or public tasks, and to direct marketing. You may withdraw consent and complain to a competent supervisory authority. The current launch-update sign-up code makes no automated decisions with legal or similarly significant effects and does not profile you. Agent and caller registration automatically refuse applicants under 18; otherwise the application does not decide or profile applications automatically.</li>
        <li><strong>Under India’s DPDP Act, where applicable and in force:</strong> withdraw consent; seek a summary of processing and information about sharing as provided by the Act; request correction, completion, updating and erasure; seek grievance redressal; and nominate another person to exercise rights in the event of death or incapacity. Relevant duties include giving authentic information and not making false or frivolous grievances.</li>
      </ul>
      <p>India’s DPDP framework has phased commencement. The owner must verify which provisions and rules are in force for HABLAR’s activities at the relevant time rather than treat all provisions as already applicable. Rights are not waived by accepting the signup agreement.</p>
    </>,
  },
  {
    id: 'review',
    title: '11. Notice updates and future service',
    body: <>
      <p>This notice describes the current pre-launch website, the optional launch-update form, agent registration, agent sign-in, caller registration and caller sign-in. A future listening service or new data use would need its own accurate disclosures before it starts. Changes to this page do not by themselves grant consent to a new purpose.</p>
      <p><strong>Before public collection, the owner and legal adviser must resolve:</strong> operator identity and jurisdiction; privacy and grievance routes; legal bases and applicable commencement dates; provider/recipient and transfer details; retention and rights handling; and any required child/guardian-consent safeguards. The launch-update form does not collect age or verify parental consent. Agent and caller registration refuse a date of birth under 18 but do not verify it. No age verification or child-data compliance is established by this page.</p>
      <p>The API labels launch-update, agent self-registration and caller registration consent records with privacy notice version “draft-v6-2026-12-26”; signup-agreement acceptance remains recorded under the existing terms version. Updating this text does not re-consent existing records. The owner must reconcile notice versioning and any necessary fresh consent before relying on it for public collection.</p>
    </>,
  },
];

export default function LegalPage({ footer }: { footer: ReactNode }) {
  const title = 'Privacy Notice';
  const sections = privacySections;
  useEffect(() => {
    // Wouter preserves scroll between routes; open each policy at its heading or named section.
    const target = document.getElementById(window.location.hash.slice(1) || 'legal-main');
    if (window.location.hash) {
      target?.focus({ preventScroll: true });
      target?.scrollIntoView({ behavior: 'instant' });
    } else {
      const scrollport = document.querySelector<HTMLElement>('.app-scrollport');
      if (scrollport) scrollport.scrollTo({ top: 0, behavior: 'instant' });
      else window.scrollTo({ top: 0, behavior: 'instant' });
    }
  }, []);

  return (
    <div className="legal-page">
      <a className="legal-skip" href="#legal-main">Skip to legal content</a>
      <header className="legal-top">
        <Link href="/" className="brand-mini" aria-label="HABLAR home — Your safe space to express">
          <BrandLogo
            src={`${import.meta.env.BASE_URL}brand/hablar-logo-transparent.png`}
            alt=""
          />
          <span className="legal-brand-tagline">Your safe space to express</span>
        </Link>
        <nav aria-label="Legal pages">
          <Link href="/privacy" aria-current="page">Privacy Notice</Link>
        </nav>
        <ThemeSelector />
      </header>
      <main id="legal-main" tabIndex={-1} className="legal-content" aria-labelledby="legal-title">
        <Link className="legal-back legal-back-top" href="/"><ArrowLeft size={16} aria-hidden="true" /> Back to HABLAR</Link>
        <article>
          <span className="section-kicker">HABLAR / Pre-launch website</span>
          <h1 id="legal-title"><Rainbow>{title}</Rainbow></h1>
          <p className="legal-date">Content reviewed: <time dateTime="2026-12-26">26 December 2026</time></p>
          <nav className="legal-toc" aria-label={`${title} contents`}>
            <h2><Rainbow>On this page</Rainbow></h2>
            <ol>{sections.map((section) => <li key={section.id}><a href={`#${section.id}`}>{section.title.replace(/^\d+\. /, '')}</a></li>)}</ol>
          </nav>
          {sections.map((section) => (
            <section id={section.id} tabIndex={-1} aria-labelledby={`${section.id}-heading`} key={section.id}>
              <h2 id={`${section.id}-heading`}><Rainbow>{section.title}</Rainbow></h2>
              {section.body}
            </section>
          ))}
          <Link className="legal-back" href="/"><ArrowLeft size={16} aria-hidden="true" /> Back to HABLAR</Link>
        </article>
      </main>
      {footer}
    </div>
  );
}
