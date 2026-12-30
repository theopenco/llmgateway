import {
	createHash,
	generateKeyPairSync,
	randomUUID,
	sign,
	type KeyObject,
} from "node:crypto";
import { inflateRawSync } from "node:zlib";

const VALID_FOR_MS = 5 * 60_000;

const { publicKey, privateKey } = generateKeyPairSync("rsa", {
	modulusLength: 2048,
});

function der(tag: number, ...content: Buffer[]): Buffer {
	const body = Buffer.concat(content);
	const length =
		body.length < 128
			? Buffer.from([body.length])
			: Buffer.from([0x82, body.length >> 8, body.length & 255]);
	return Buffer.concat([Buffer.from([tag]), length, body]);
}

/** A self-signed certificate; Node can read certificates but not create one. */
function selfSignedCertificate(publicKey: KeyObject, privateKey: KeyObject) {
	const algorithm = der(
		0x30,
		Buffer.from("06092a864886f70d01010b0500", "hex"), // sha256WithRSAEncryption
	);
	const name = der(
		0x30,
		der(
			0x31,
			der(
				0x30,
				Buffer.from("0603550403", "hex"), // commonName
				der(0x0c, Buffer.from("idp.example.com")),
			),
		),
	);
	const body = der(
		0x30,
		der(0xa0, der(0x02, Buffer.from([2]))),
		der(0x02, Buffer.from([1])),
		algorithm,
		name,
		der(
			0x30,
			der(0x17, Buffer.from("200101000000Z")),
			der(0x17, Buffer.from("491231235959Z")),
		),
		name,
		publicKey.export({ type: "spki", format: "der" }),
	);
	return der(
		0x30,
		body,
		algorithm,
		der(0x03, Buffer.from([0]), sign("sha256", body, privateKey)),
	).toString("base64");
}

export const testIdp = {
	entityId: "https://idp.example.com/entity",
	entryPoint: "https://idp.example.com/sso",
	certificate: selfSignedCertificate(publicKey, privateKey),
};

/** Reads the request in the URL that sends the browser to the IdP. */
export function readSamlRequest(redirectUrl: string) {
	const request = new URL(redirectUrl).searchParams.get("SAMLRequest");
	const xml = inflateRawSync(Buffer.from(request ?? "", "base64")).toString();
	const id = xml.match(/\bID="([^"]+)"/)?.[1];
	const issuer = xml.match(/<saml:Issuer[^>]*>([^<]+)</)?.[1];
	if (!id || !issuer) {
		throw new Error("The SAML request has no ID or issuer");
	}
	return { id, issuer };
}

/**
 * The IdP's signed answer for `email`. The XML is written in canonical form
 * (sorted attributes, no empty-element tags), so it is hashed as it stands.
 */
export function signedSamlResponse(options: {
	email: string;
	acsUrl: string;
	audience: string;
	inResponseTo: string;
}): string {
	const { email, acsUrl, audience, inResponseTo } = options;
	const id = `_${randomUUID()}`;
	const now = new Date().toISOString();
	const from = new Date(Date.now() - 60_000).toISOString();
	const until = new Date(Date.now() + VALID_FOR_MS).toISOString();
	const issuer = `<saml:Issuer>${testIdp.entityId}</saml:Issuer>`;
	const open = `<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${id}" IssueInstant="${now}" Version="2.0">${issuer}`;
	const rest =
		`<saml:Subject><saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">${email}</saml:NameID>` +
		`<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData InResponseTo="${inResponseTo}" NotOnOrAfter="${until}" Recipient="${acsUrl}"></saml:SubjectConfirmationData></saml:SubjectConfirmation></saml:Subject>` +
		`<saml:Conditions NotBefore="${from}" NotOnOrAfter="${until}"><saml:AudienceRestriction><saml:Audience>${audience}</saml:Audience></saml:AudienceRestriction></saml:Conditions>` +
		`<saml:AuthnStatement AuthnInstant="${now}" SessionIndex="${id}"><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:Password</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement>` +
		`</saml:Assertion>`;
	const digest = createHash("sha256")
		.update(open + rest)
		.digest("base64");
	const signedInfo =
		`<ds:SignedInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#">` +
		`<ds:CanonicalizationMethod Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"></ds:CanonicalizationMethod>` +
		`<ds:SignatureMethod Algorithm="http://www.w3.org/2001/04/xmldsig-more#rsa-sha256"></ds:SignatureMethod>` +
		`<ds:Reference URI="#${id}"><ds:Transforms>` +
		`<ds:Transform Algorithm="http://www.w3.org/2000/09/xmldsig#enveloped-signature"></ds:Transform>` +
		`<ds:Transform Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"></ds:Transform>` +
		`</ds:Transforms><ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"></ds:DigestMethod>` +
		`<ds:DigestValue>${digest}</ds:DigestValue></ds:Reference></ds:SignedInfo>`;
	const signature =
		`<ds:Signature xmlns:ds="http://www.w3.org/2000/09/xmldsig#">${signedInfo}` +
		`<ds:SignatureValue>${sign("sha256", Buffer.from(signedInfo), privateKey).toString("base64")}</ds:SignatureValue>` +
		`<ds:KeyInfo><ds:X509Data><ds:X509Certificate>${testIdp.certificate}</ds:X509Certificate></ds:X509Data></ds:KeyInfo></ds:Signature>`;
	const response =
		`<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" Destination="${acsUrl}" ID="_${randomUUID()}" InResponseTo="${inResponseTo}" IssueInstant="${now}" Version="2.0">` +
		`<saml:Issuer xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion">${testIdp.entityId}</saml:Issuer>` +
		`<samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"></samlp:StatusCode></samlp:Status>` +
		`${open}${signature}${rest}</samlp:Response>`;
	return Buffer.from(response).toString("base64");
}
