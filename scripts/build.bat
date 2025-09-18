@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion

REM Se positionner à la racine du projet
cd /d "%~dp0.."

echo ========================================
echo   BUILD NESTJS POUR DÉPLOIEMENT
echo ========================================
echo.

echo Répertoire courant: %CD%
echo.

echo [1/6] Nettoyage des builds précédents...
if exist deploy (
    echo Suppression de l'ancien dossier deploy...
    rd /s /q deploy 2>nul
    if exist deploy (
        echo ERREUR: Impossible de supprimer le dossier deploy.
        echo Fermez les explorateurs de fichiers ouverts et réessayez.
        pause
        exit /b 1
    )
)

if exist dist (
    echo Suppression de l'ancien dossier dist...
    rd /s /q dist 2>nul
)

echo [2/6] Installation des dépendances...
call npm install
if !errorlevel! neq 0 (
    echo ERREUR: Échec de l'installation des dépendances.
    pause
    exit /b 1
)

echo [3/6] Construction de l'application...
call npm run build
if !errorlevel! neq 0 (
    echo ERREUR: Échec de la construction.
    pause
    exit /b 1
)

echo Contenu du répertoire après build:
dir

if not exist dist (
    echo ERREUR: Le dossier dist n'existe pas après le build.
    pause
    exit /b 1
)

echo [4/6] Création du dossier de déploiement...
mkdir deploy 2>nul
if not exist deploy (
    echo ERREUR: Impossible de créer le dossier deploy.
    pause
    exit /b 1
)

echo [5/6] Copie des fichiers vers le dossier de déploiement...
xcopy dist deploy\dist /E /I /Y /H
if !errorlevel! neq 0 (
    echo AVERTISSEMENT: Problème lors de la copie du dossier dist.
)

xcopy node_modules deploy\node_modules /E /I /Y /H
if !errorlevel! neq 0 (
    echo AVERTISSEMENT: Problème lors de la copie de node_modules.
)

if exist package.json (
    copy package.json deploy\ >nul
)
if exist package-lock.json (
    copy package-lock.json deploy\ >nul
)
if exist .env (
    copy .env deploy\ >nul
) else (
    echo ATTENTION: Fichier .env non trouvé.
)

if exist prisma (
    xcopy prisma deploy\prisma /E /I /Y /H
)

echo [6/6] Vérification finale...
if not exist deploy\dist\main.js (
    echo ERREUR CRITIQUE: Fichier principal dist/main.js non trouvé après build.
    echo Liste des fichiers dans deploy\dist:
    if exist deploy\dist dir deploy\dist
    pause
    exit /b 1
)

echo.
echo ========================================
echo   ✅ BUILD RÉUSSI
echo ========================================
echo.
echo 📁 Dossier créé: %CD%\deploy
echo.
echo 📋 Prochaines étapes:
echo 1. Copiez le CONTENU du dossier 'deploy' (pas le dossier lui-même)
echo    vers C:\SIGCOM\app sur la machine de production
echo 2. Sur la machine de production, exécutez C:\SIGCOM\scripts\deploy.bat
echo.
pause