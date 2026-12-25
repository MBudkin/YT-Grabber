function Write-ReleaseSignature([string]$Path, [string]$SignaturePath) {
    $key = [System.Security.Cryptography.CngKey]::Open('YT-Grabber-Release-v1')
    try {
        $rsa = [System.Security.Cryptography.RSACng]::new($key)
        try {
            $stream = [IO.File]::OpenRead($Path)
            try {
                $signature = $rsa.SignData($stream,
                    [System.Security.Cryptography.HashAlgorithmName]::SHA256,
                    [System.Security.Cryptography.RSASignaturePadding]::Pss)
            } finally { $stream.Dispose() }
            [IO.File]::WriteAllBytes($SignaturePath, $signature)
        } finally { $rsa.Dispose() }
    } finally { $key.Dispose() }
}
