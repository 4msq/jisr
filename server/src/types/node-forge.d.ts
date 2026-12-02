declare module 'node-forge' {
  namespace forge {
    namespace md {
      namespace sha256 {
        function create(): unknown;
      }
    }
    namespace random {
      function getBytesSync(count: number): string;
    }
    namespace util {
      function bytesToHex(bytes: string): string;
    }
    namespace pki {
      interface KeyPair {
        publicKey: unknown;
        privateKey: unknown;
      }
      interface CertificateField {
        name?: string;
        shortName?: string;
        value: string;
      }
      interface SanAltName {
        type: number;
        value?: string;
        ip?: string;
      }
      interface CertificateExtension {
        name: string;
        altNames?: SanAltName[];
        [key: string]: unknown;
      }
      interface Certificate {
        publicKey: unknown;
        serialNumber: string;
        validity: {
          notBefore: Date;
          notAfter: Date;
        };
        subject: {
          attributes: CertificateField[];
        };
        setSubject(attrs: CertificateField[]): void;
        setIssuer(attrs: CertificateField[]): void;
        setExtensions(exts: CertificateExtension[]): void;
        getExtension(name: string): CertificateExtension | null;
        generateSubjectKeyIdentifier(): { getBytes(): string };
        sign(privateKey: unknown, md?: unknown): void;
        verify(child: Certificate): boolean;
      }
      namespace rsa {
        function generateKeyPair(bits: number): KeyPair;
      }
      function createCertificate(): Certificate;
      function certificateToPem(cert: Certificate): string;
      function certificateFromPem(pem: string): Certificate;
      function privateKeyToPem(key: unknown): string;
      function privateKeyFromPem(pem: string): unknown;
    }
  }
  export default forge;
}
